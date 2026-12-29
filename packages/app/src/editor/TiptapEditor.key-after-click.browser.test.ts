import type { HocuspocusProvider } from '@hocuspocus/provider';
import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor, getSchema, isMacOS } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { afterEach, assert, beforeEach, expect, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { initializeBrainScope } from '@/lib/brain-scope';
import { textPosition } from './editor-rig.test-helper';
import { sharedExtensions } from './extensions/shared';
import { buildPatternDConstructorOptions } from './TiptapEditor';

const clipboard = {
  attach: () => {},
  editorProps: {
    clipboardTextSerializer: () => '',
    clipboardSerializer: {},
    handlePaste: () => false,
    handleDrop: () => false,
    handleDOMEvents: { copy: () => false, cut: () => false },
  },
} as unknown as Parameters<typeof buildPatternDConstructorOptions>[0]['clipboard'];

const TABLE = '| a | b |\n| - | - |\n| 1 | 2 |\n';
const NESTED_TASKS = '- [ ] a\n  - [ ] b\n  - [ ] c\n- [ ] d\n';

const mdManager = new MarkdownManager({ extensions: coreExtensions });
const schema = getSchema(sharedExtensions);
const cleanups: Array<() => void> = [];

beforeEach(() => {
  initializeBrainScope({ brainPath: '/acme/roadmap' });
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  initializeBrainScope({ brainPath: null });
});

function mountedEditor(markdown: string): Editor {
  const ydoc = new Y.Doc();
  prosemirrorJSONToYXmlFragment(schema, mdManager.parse(markdown), ydoc.getXmlFragment('default'));
  const awareness = new Awareness(ydoc);
  const provider = {
    document: ydoc,
    configuration: { name: `key-after-click-${crypto.randomUUID()}` },
    awareness,
  } as unknown as HocuspocusProvider;
  const editor = new Editor(buildPatternDConstructorOptions({ provider, clipboard, ctorStart: 0 }));
  const host = window.document.createElement('div');
  window.document.body.append(host);
  editor.mount(host);
  cleanups.push(() => {
    editor.destroy();
    host.remove();
    awareness.destroy();
    ydoc.destroy();
  });
  return editor;
}

function endOfTextblock(doc: PmNode, text: string): number {
  const ends: number[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock && node.textContent === text) ends.push(pos + 1 + node.content.size);
    return !node.isTextblock;
  });
  if (ends.length !== 1)
    throw new Error(`expected one textblock reading "${text}", found ${ends.length}`);
  return ends[0] as number;
}

function placeDomCaretAtEndOf(editor: Editor, text: string): void {
  const { node, offset } = editor.view.domAtPos(endOfTextblock(editor.state.doc, text));
  window.document.getSelection()?.collapse(node, offset);
}

function cellHolding(editor: Editor, text: string): HTMLTableCellElement {
  const cells = Array.from(editor.view.dom.querySelectorAll('td'));
  const matches = cells.filter((cell) => cell.textContent === text);
  if (matches.length !== 1)
    throw new Error(`expected one cell reading "${text}", found ${matches.length}`);
  return matches[0] as HTMLTableCellElement;
}

function selectDomText(editor: Editor, text: string): void {
  const texts = window.document.createTreeWalker(editor.view.dom, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const node = texts.currentNode as Text;
    const start = node.data.indexOf(text);
    if (start === -1) continue;
    window.document.getSelection()?.setBaseAndExtent(node, start, node, start + text.length);
    return;
  }
  throw new Error(`expected the editor to show "${text}"`);
}

async function focusPageOutside(editor: Editor): Promise<void> {
  const outside = window.document.createElement('button');
  outside.textContent = 'Outside the editor';
  editor.view.dom.before(outside);
  await userEvent.click(outside);
  expect(window.document.activeElement).toBe(outside);
}

function selectedText(editor: Editor): string {
  const { from, to } = editor.state.selection;
  return editor.state.doc.textBetween(from, to);
}

function domCaretBlockText(): string | null {
  const anchor = window.document.getSelection()?.anchorNode ?? null;
  const element = anchor instanceof Element ? anchor : (anchor?.parentElement ?? null);
  return element?.closest('td, th, p')?.textContent ?? null;
}

function press(editor: Editor, key: string): void {
  editor.view.dom.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }),
  );
}

function pressLineEnd(editor: Editor): void {
  editor.view.dom.dispatchEvent(
    new KeyboardEvent(
      'keydown',
      isMacOS()
        ? { key: 'ArrowRight', metaKey: true, bubbles: true, cancelable: true }
        : { key: 'End', bubbles: true, cancelable: true },
    ),
  );
}

function holdTimeoutsStartedByFocus(editor: Editor): Array<() => void> {
  const held: Array<() => void> = [];
  const { dom } = editor.view;
  dom.addEventListener(
    'focus',
    () => {
      const timeout = vi.spyOn(window, 'setTimeout').mockImplementation((callback) => {
        held.push(callback);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      });
      dom.addEventListener('focus', () => timeout.mockRestore(), { once: true });
    },
    { capture: true, once: true },
  );
  return held;
}

function textblocks(doc: PmNode): string[] {
  const texts: string[] = [];
  doc.descendants((node) => {
    if (node.isTextblock) texts.push(node.textContent);
    return !node.isTextblock;
  });
  return texts;
}

test('a click in an unfocused editor moves the caret to the clicked cell before the next key', async () => {
  const editor = mountedEditor(TABLE);
  editor.commands.setTextSelection(endOfTextblock(editor.state.doc, '2'));
  expect(editor.view.hasFocus()).toBe(false);

  await userEvent.click(cellHolding(editor, '1'));

  expect(editor.view.hasFocus()).toBe(true);
  expect(window.document.getSelection()?.isCollapsed).toBe(true);
  expect(domCaretBlockText()).toBe('1');
  pressLineEnd(editor);
  press(editor, 'Tab');
  expect(editor.state.selection.$from.parent.textContent).toBe('2');
  expect(textblocks(editor.state.doc)).toEqual(['a', 'b', '1', '2']);
});

test('a double-click and a drag from it select whole words without spaces, even when the page changes meanwhile', async ({
  onTestFinished,
}) => {
  const editor = mountedEditor('我们在本周的**会议**上讨论预算');
  vi.setSystemTime(new Date());
  onTestFinished(async () => {
    vi.useRealTimers();
    await commands.mouse(['up']);
  });
  const word = page.getByText('会议', { exact: true }).element().getBoundingClientRect();
  const y = word.top + word.height / 2;

  await commands.mouse([{ to: { x: word.left + word.width / 8, y } }, 'down', 'up', 'down']);
  expect(selectedText(editor)).toBe('会议');

  const { state, view } = editor;
  view.dom.style.textIndent = `${word.width / 4}px`;
  view.dispatch(state.tr.insertText('。', endOfTextblock(state.doc, state.doc.textContent)));
  await commands.mouse([{ to: { x: word.left + word.width / 8, y: y + 4 } }]);
  expect(selectedText(editor)).toBe('的会议');
});

test.for([
  { does: 'Left', keys: '{ArrowLeft}' },
  {
    does: 'going to the start of the line',
    keys: isMacOS() ? '{Meta>}{ArrowLeft}{/Meta}' : '{Home}',
  },
])(
  '$does just after a double-click lets you type before the first word',
  async ({ keys }, { onTestFinished }) => {
    const editor = mountedEditor('**Elephants** travel together.');
    expect(editor.view.hasFocus()).toBe(false);
    vi.setSystemTime(new Date());
    onTestFinished(() => {
      vi.useRealTimers();
    });
    await page.getByText('Elephants', { exact: true }).dblClick();
    expect(selectedText(editor)).toBe('Elephants');

    await userEvent.keyboard(`${keys}x`);

    expect(editor.state.doc.textContent).toBe('xElephants travel together.');
  },
);

test.for([
  { page: 'quick', sinceFocus: 0 },
  { page: 'busy', sinceFocus: 300 },
])(
  'Left keeps the first word on a $page page when the check after focus runs before the editor sees the move',
  async ({ sinceFocus }, { onTestFinished }) => {
    const editor = mountedEditor('**Elephants** travel together.');
    const focusedAt = Date.now();
    vi.setSystemTime(focusedAt);
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const heldChecks = holdTimeoutsStartedByFocus(editor);
    await page.getByText('Elephants', { exact: true }).dblClick();
    expect(selectedText(editor)).toBe('Elephants');
    expect(heldChecks).not.toHaveLength(0);
    vi.setSystemTime(focusedAt + sinceFocus);

    const selectedWhenChecked: string[] = [];
    const checkBeforeTheEditorSeesTheMove = () => {
      if (!document.getSelection()?.isCollapsed) return;
      for (const check of heldChecks.splice(0)) {
        selectedWhenChecked.push(selectedText(editor));
        check();
      }
    };
    window.addEventListener('selectionchange', checkBeforeTheEditorSeesTheMove, true);
    onTestFinished(() => {
      window.removeEventListener('selectionchange', checkBeforeTheEditorSeesTheMove, true);
    });
    await userEvent.keyboard('{ArrowLeft>}');
    await expect.poll(() => heldChecks).toHaveLength(0);
    await userEvent.keyboard('{/ArrowLeft}x');

    expect(new Set(selectedWhenChecked)).toEqual(new Set(['Elephants']));
    expect(editor.state.doc.textContent).toBe('xElephants travel together.');
  },
);

test('a held Right at the end does not let a focus reset undo the next click', async ({
  onTestFinished,
}) => {
  const editor = mountedEditor('First\n\nLast');
  vi.setSystemTime(new Date());
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await page.getByText('Last').click();
  expect(editor.state.selection.head).toBe(endOfTextblock(editor.state.doc, 'Last'));
  await userEvent.keyboard('{ArrowRight>}');
  await page.getByText('First').click();
  expect(editor.state.selection.head).toBe(endOfTextblock(editor.state.doc, 'First'));

  const { node, offset } = editor.view.domAtPos(1);
  const selection = document.getSelection();
  assert(selection);
  selection.collapse(node, offset);
  await userEvent.keyboard('{/ArrowRight}x');

  expect(textblocks(editor.state.doc)).toEqual(['Firstx', 'Last']);
});

test('the check after focus returns the caret to its place on a page that starts with a checklist', async () => {
  const editor = mountedEditor('- [ ] Pack\n\nLast');
  editor.commands.setTextSelection(endOfTextblock(editor.state.doc, 'Last'));
  const heldChecks = holdTimeoutsStartedByFocus(editor);

  editor.view.dom.focus();
  expect(domCaretBlockText()).not.toBe('Last');
  for (const check of heldChecks) check();
  expect(domCaretBlockText()).toBe('Last');
  await userEvent.keyboard('x');

  expect(textblocks(editor.state.doc)).toEqual(['Pack', 'Lastx']);
});

test('a word selected before the editor has focus, as a long press does, stays selected', async () => {
  const editor = mountedEditor('Notes\n\nWonderful elephants\n');
  await focusPageOutside(editor);
  const focused = vi.fn();
  editor.view.dom.addEventListener('focus', focused);

  selectDomText(editor, 'elephants');

  expect(focused).toHaveBeenCalledOnce();
  await expect.poll(() => selectedText(editor)).toBe('elephants');
  expect(window.document.getSelection()?.toString()).toBe('elephants');
});

test.for([
  {
    order: 'after the editor gets focus',
    select: (editor: Editor) => {
      editor.view.dom.focus();
      selectDomText(editor, 'elephants');
    },
  },
  {
    order: 'before the editor gets focus',
    select: (editor: Editor) => selectDomText(editor, 'elephants'),
  },
])(
  'a word selected $order survives an update that lands before selectionchange',
  async ({ select }) => {
    const editor = mountedEditor('Notes\n\nWonderful elephants\n');
    await focusPageOutside(editor);
    const focused = vi.fn();
    editor.view.dom.addEventListener('focus', focused);
    const selectionChanged = vi.fn();
    window.document.addEventListener('selectionchange', selectionChanged);
    cleanups.push(() => window.document.removeEventListener('selectionchange', selectionChanged));

    select(editor);
    editor.view.dispatch(editor.state.tr);

    expect(focused).toHaveBeenCalledOnce();
    expect(selectionChanged).not.toHaveBeenCalled();
    expect(selectedText(editor)).toBe('');
    await expect.poll(() => selectedText(editor)).toBe('elephants');
    expect(window.document.getSelection()?.toString()).toBe('elephants');
  },
);

test('End then Tab acts in the cell holding the caret while the editor still holds the last cell', () => {
  const editor = mountedEditor(TABLE);
  editor.view.dom.focus();
  editor.commands.setTextSelection(endOfTextblock(editor.state.doc, '2'));
  placeDomCaretAtEndOf(editor, '1');

  pressLineEnd(editor);
  press(editor, 'Tab');

  expect(editor.state.selection.$from.parent.textContent).toBe('2');
  expect(textblocks(editor.state.doc)).toEqual(['a', 'b', '1', '2']);
});

test('End then Delete merges at the item holding the caret while the editor still holds the last item', () => {
  const editor = mountedEditor(NESTED_TASKS);
  editor.view.dom.focus();
  editor.commands.setTextSelection(endOfTextblock(editor.state.doc, 'd'));
  placeDomCaretAtEndOf(editor, 'c');

  pressLineEnd(editor);
  press(editor, 'Delete');

  expect(textblocks(editor.state.doc)).toEqual(['a', 'b', 'cd']);
});

function scrollableEditor(markdown: string) {
  const editor = mountedEditor(markdown);
  const { view } = editor;
  const host = view.dom.parentElement;
  assert(host);
  host.dataset.testid = 'editor-scroll-container';
  host.style.cssText =
    'position:fixed;inset:20px auto auto 20px;width:360px;height:180px;padding:12px;overflow:auto;line-height:24px';
  view.focus();
  return { editor, view, host };
}

const LINES = Array.from({ length: 20 }, (_, i) => `Line ${i}`);

test.each([
  { what: 'empty lines', page: LINES.join('\n\n'), typed: '' },
  { what: 'list items', page: LINES.map((line) => `- ${line}`).join('\n'), typed: 'x' },
  { what: 'lines of a quote', page: LINES.map((line) => `> ${line}`).join('\n>\n'), typed: 'x' },
  {
    what: 'rows of a table',
    page: ['| Line 0 |', '| - |', ...LINES.slice(1).map((line) => `| ${line} |`)].join('\n'),
    typed: '',
  },
])('Enter for successive $what keeps the caret above the current composer inset', async (row) => {
  const { editor, view, host } = scrollableEditor(row.page);
  editor.commands.setTextSelection(textPosition(editor, 'Line 0') + 'Line 0'.length);
  host.style.scrollPaddingBottom = '60px';
  await userEvent.keyboard(`{Enter}${row.typed}`);
  expect(host.scrollTop).toBe(0);

  for (const inset of [60, 60, 60, 60, 90, 90, 0]) {
    host.style.scrollPaddingBottom = `${inset}px`;
    const before = { scrollTop: host.scrollTop, head: view.state.selection.head };
    await userEvent.keyboard('{Enter}');
    expect(view.state.selection.head).toBeGreaterThan(before.head);
    const caret = view.coordsAtPos(view.state.selection.head);
    const bottom = host.getBoundingClientRect().top + host.clientHeight;
    expect(caret.bottom).toBeLessThanOrEqual(bottom - inset + 1);
    if (inset === 0) expect(host.scrollTop).toBe(before.scrollTop);
    if (row.typed) await userEvent.keyboard(row.typed);
  }
  expect(host.scrollTop).toBeGreaterThan(0);
});

test('typing skips exact caret measurement in a fully visible paragraph but scrolls to a distant one', () => {
  const { editor, view, host } = scrollableEditor(
    ['First', ...Array.from({ length: 20 }, (_, i) => `Line ${i}`), 'Last'].join('\n\n'),
  );
  editor.commands.setTextSelection(endOfTextblock(view.state.doc, 'First'));
  const measure = vi.spyOn(view, 'coordsAtPos');
  view.dispatch(view.state.tr.insertText('!').scrollIntoView());
  expect(domCaretBlockText()).toBe('First!');
  expect(host.scrollTop).toBe(0);
  expect(measure).not.toHaveBeenCalled();

  editor.commands.setTextSelection(endOfTextblock(view.state.doc, 'Last'));
  host.scrollTop = 0;
  measure.mockClear();
  view.dispatch(view.state.tr.insertText('!').scrollIntoView());
  expect(domCaretBlockText()).toBe('Last!');
  expect(host.scrollTop).toBeGreaterThan(0);
  expect(measure).toHaveBeenCalled();
  const caret = view.coordsAtPos(view.state.selection.head);
  expect(caret.bottom).toBeLessThanOrEqual(host.getBoundingClientRect().bottom + 1);
});

test('typing after scrolling down brings the first paragraph back into view', () => {
  const { editor, view, host } = scrollableEditor(
    ['First', ...Array.from({ length: 20 }, (_, i) => `Line ${i}`)].join('\n\n'),
  );
  editor.commands.setTextSelection(endOfTextblock(view.state.doc, 'First'));
  host.scrollTop = host.scrollHeight;
  const top = host.getBoundingClientRect().top;
  expect(view.coordsAtPos(view.state.selection.head).top).toBeLessThan(top);
  view.dispatch(view.state.tr.insertText('!').scrollIntoView());
  expect(view.coordsAtPos(view.state.selection.head).top).toBeGreaterThanOrEqual(top);
});

test('typing reveals a caret clipped by the horizontally scrolled workspace', () => {
  const { editor, view, host } = scrollableEditor('First');
  const workspace = document.createElement('div');
  workspace.dataset.editorWorkspace = '';
  workspace.style.cssText =
    'position:fixed;left:120px;top:20px;width:140px;height:240px;overflow-x:auto';
  host.before(workspace);
  workspace.append(host);
  cleanups.push(() => workspace.remove());
  host.style.position = 'relative';
  host.style.width = '240px';
  view.focus();
  editor.commands.setTextSelection(endOfTextblock(view.state.doc, 'First'));
  workspace.scrollLeft = 110;
  const left = workspace.getBoundingClientRect().left;
  const caret = view.coordsAtPos(view.state.selection.head);
  expect(caret.left).toBeGreaterThan(host.getBoundingClientRect().left);
  expect(caret.left).toBeLessThan(left);
  expect(view.props.handleScrollToSelection?.(view)).toBe(false);
  view.dispatch(view.state.tr.insertText('x').scrollIntoView());
  expect(view.coordsAtPos(view.state.selection.head).left).toBeGreaterThanOrEqual(left);
});

test('typing at the end of a wrapped paragraph scrolls the caret into the pane', () => {
  const paragraph = 'A long line of text. '.repeat(60).trim();
  const { editor, view, host } = scrollableEditor(paragraph);
  editor.commands.setTextSelection(endOfTextblock(view.state.doc, paragraph));
  host.scrollTop = 0;
  const bottom = host.getBoundingClientRect().bottom;
  expect(view.coordsAtPos(view.state.selection.head).bottom).toBeGreaterThan(bottom);
  view.dispatch(view.state.tr.insertText('!').scrollIntoView());
  expect(view.coordsAtPos(view.state.selection.head).bottom).toBeLessThanOrEqual(bottom + 1);
});

test('a keydown that carries no key, as browser autofill sends, raises no error in the visual editor', () => {
  const editor = mountedEditor('Text\n');
  editor.view.dom.focus();
  expect(editor.isEditable).toBe(true);
  const before = editor.getJSON();
  const errors: unknown[] = [];
  const recordError = (event: ErrorEvent) => errors.push(event.error);
  window.addEventListener('error', recordError);
  editor.view.dom.dispatchEvent(new Event('keydown', { bubbles: true, cancelable: true }));
  window.removeEventListener('error', recordError);

  expect(errors).toEqual([]);
  expect(editor.getJSON()).toEqual(before);
});
