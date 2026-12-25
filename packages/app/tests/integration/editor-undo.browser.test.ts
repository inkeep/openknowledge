import {
  bindFrontmatterDoc,
  LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT,
} from '@inkeep/openknowledge-core';
import { Editor, isMacOS } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { createElement } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { page as screen, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { composeAndWriteRawBody, replaceRawBody } from '../../../server/src/bridge-intake.ts';
import { AddPropertiesButton } from '../../src/components/AddPropertiesButton';
import { PropertyProvider } from '../../src/components/PropertyContext';
import { PropertyPanel } from '../../src/components/PropertyPanel';
import { OK_INTERNAL_CLIPBOARD_MIME } from '../../src/editor/clipboard/comment-scrub';
import { readUndoManager, textPosition } from '../../src/editor/editor-rig.test-helper';
import { getMarkdownSourceViewForDoc } from '../../src/editor/full-page-cm-views';
import {
  appendToParagraph,
  applyRemoteChange,
  buildSeededPatternDProvider,
  fakeClipboard,
  type SeededPatternDProvider,
} from '../../src/editor/pattern-d-provider.test-helper';
import { TAB_REPLAY_ORIGIN } from '../../src/editor/provider-pool';
import { SourceEditor } from '../../src/editor/SourceEditor';
import { buildPatternDConstructorOptions } from '../../src/editor/TiptapEditor';
import { renderWithPersonalSettings } from '../../src/test-utils/personal-settings.test-helper';
import { withEmptyFileList } from '../browser/editor-files.test-helper';

withEmptyFileList();

const START = 'Meeting notes\n';
const UNDO = '{ControlOrMeta>}z{/ControlOrMeta}';
const REDO_KEYS = [
  { keys: 'Mod+Shift+Z', press: '{ControlOrMeta>}{Shift>}Z{/Shift}{/ControlOrMeta}' },
  ...(isMacOS() ? [] : [{ keys: 'Ctrl+Y', press: '{Control>}y{/Control}' }]),
];

interface PageText {
  readonly shown: string;
  readonly shared: string;
}

interface OpenEditor {
  readonly page: SeededPatternDProvider;
  readonly surface: HTMLElement;
  read(): PageText;
}

function seededPage(markdown = START): SeededPatternDProvider {
  const page = buildSeededPatternDProvider('undo', (doc) => replaceRawBody(doc, markdown));
  onTestFinished(page.cleanup);
  return page;
}

function openVisualEditor(markdown = START): OpenEditor & { readonly editor: Editor } {
  const page = seededPage(markdown);
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider: page.provider,
      clipboard: fakeClipboard,
      ctorStart: 0,
    }),
  );
  const host = document.createElement('div');
  document.body.append(host);
  editor.mount(host);
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  return {
    page,
    editor,
    surface: editor.view.dom,
    read: () => ({
      shown: [...editor.view.dom.querySelectorAll(':scope > p')]
        .map(({ textContent }) => textContent)
        .join('\n'),
      shared: page.fragment
        .toArray()
        .map((block) =>
          block instanceof Y.XmlElement ? block.toArray().map(String).join('') : String(block),
        )
        .join('\n'),
    }),
  };
}

function openMarkdownEditor(): OpenEditor & { showVisualEditor(visual: boolean): void } {
  const page = seededPage();
  const source = page.ydoc.getText('source');
  const markdownEditor = (isSourceModeActive: boolean) =>
    createElement(SourceEditor, {
      documentPath: page.documentPath,
      provider: page.provider,
      ytext: source,
      isSourceModeActive,
      isSlideDeck: false,
    });
  const { rerender } = renderWithPersonalSettings(markdownEditor(true));
  const view = getMarkdownSourceViewForDoc(page.documentPath);
  if (view === null) throw new Error('The Markdown editor did not mount');
  return {
    page,
    surface: view.contentDOM,
    read: () => ({ shown: view.state.doc.toString(), shared: source.toString() }),
    showVisualEditor: (visual) => rerender(markdownEditor(!visual)),
  };
}

async function typeAtEnd({ surface }: OpenEditor, text: string): Promise<void> {
  await userEvent.click(surface);
  await userEvent.keyboard(`{ControlOrMeta>}{End}{/ControlOrMeta}${text}`);
}

function holdFramesForLongerThanAnUndoStep(): void {
  let heldUntil: number | undefined;
  const frames = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => {
    heldUntil ??= performance.now() + 1_000;
    const wait = Math.max(0, heldUntil - performance.now());
    return window.setTimeout(() => callback(performance.now()), wait);
  });
  onTestFinished(() => frames.mockRestore());
}

async function pasteInPieces(
  { surface, read }: OpenEditor,
  { format, data, arrives }: { format: string; data: string; arrives: string },
  afterFirstPiece?: () => void,
): Promise<void> {
  const clipboardData = new DataTransfer();
  clipboardData.setData(format, data);
  surface.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
  );
  expect(read().shared).toContain(arrives.slice(0, 100));
  expect(read().shared).not.toContain(arrives);
  afterFirstPiece?.();
  await expect.poll(() => read().shared, { timeout: 10_000 }).toContain(arrives);
}

function pasteVeryLargePage(opened: OpenEditor, afterFirstPiece?: () => void): Promise<void> {
  const paragraph = 'pasted '.repeat(1_000).trim();
  const paragraphs = Array.from({ length: 80 }, () => paragraph);
  return pasteInPieces(
    opened,
    {
      format: 'text/html',
      data: paragraphs.map((text) => `<p>${text}</p>`).join(''),
      arrives: paragraphs.join('\n\n'),
    },
    afterFirstPiece,
  );
}

function serverRewrites(doc: Y.Doc, markdown: string): void {
  composeAndWriteRawBody(doc, markdown, 'agent');
}

function putBackAfterReconnect(doc: Y.Doc, markdown: string): void {
  const offline = new Y.Doc();
  Y.applyUpdate(offline, Y.encodeStateAsUpdate(doc));
  serverRewrites(offline, markdown);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(offline), TAB_REPLAY_ORIGIN);
  offline.destroy();
}

const EDITORS = [
  { name: 'visual', open: openVisualEditor },
  { name: 'Markdown', open: openMarkdownEditor },
] as const;

interface Writer {
  readonly who: string;
  readonly writes: string;
  write(page: SeededPatternDProvider): void | Promise<void>;
}

const WRITERS_IN_BOTH_EDITORS: readonly Writer[] = [
  {
    who: 'someone else',
    writes: 'Written by someone else',
    write: ({ ydoc }) =>
      applyRemoteChange(ydoc, (remote) =>
        serverRewrites(remote, `${START}\nWritten by someone else\n`),
      ),
  },
  {
    who: 'a reconnect',
    writes: 'Typed offline',
    write: ({ ydoc }) => putBackAfterReconnect(ydoc, `${START}\nTyped offline\n`),
  },
];

const WRITERS_IN_THE_MARKDOWN_EDITOR: readonly Writer[] = [
  {
    who: 'the property panel',
    writes: 'status: draft',
    write: ({ provider }) => {
      const properties = bindFrontmatterDoc(provider);
      onTestFinished(() => properties.dispose());
      expect(properties.patch({ status: 'draft' })).toMatchObject({ ok: true });
    },
  },
];

const ROWS = [
  ...EDITORS.flatMap((editor) => WRITERS_IN_BOTH_EDITORS.map((writer) => ({ ...editor, writer }))),
  ...WRITERS_IN_THE_MARKDOWN_EDITOR.map((writer) => ({ ...EDITORS[1], writer })),
].map((row) => ({ ...row, who: row.writer.who }));

test.each(ROWS)(
  'Undo in the $name editor takes back typing and never what $who wrote',
  async ({ open, writer }) => {
    const opened = open();
    await writer.write(opened.page);
    const before = opened.read();
    expect(before.shown).toContain(writer.writes);
    expect(before.shared).toContain(writer.writes);

    await typeAtEnd(opened, ' mine');
    expect(opened.read().shown).toContain(' mine');
    expect(opened.read().shared).toContain(' mine');

    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(before);

    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(before);
  },
);

test('One Undo in the Markdown editor takes back a very large formatted paste and brings back what it replaced', async () => {
  const opened = openMarkdownEditor();
  const before = opened.read();
  await userEvent.click(opened.surface);
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');

  holdFramesForLongerThanAnUndoStep();
  await pasteVeryLargePage(opened);
  const pasted = opened.read();
  expect(pasted.shared).not.toContain('Meeting notes');

  await userEvent.keyboard(UNDO);
  expect(opened.read()).toEqual(before);

  await userEvent.keyboard(REDO_KEYS[0].press);
  expect(opened.read()).toEqual(pasted);
});

test('Text cut in the visual editor that is too large for one message arrives in pieces, and Redo does not send it whole', async () => {
  const opened = openMarkdownEditor();
  const start = opened.read();
  await typeAtEnd(opened, 'Typed first. ');
  const before = opened.read();
  expect(before).not.toEqual(start);
  const messages: number[] = [];
  opened.page.ydoc.on('update', (update: Uint8Array) => messages.push(update.byteLength));

  const markdown = `${'語'.repeat(999)}\n`.repeat(520);
  expect(markdown.length).toBeLessThan(LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT);
  await pasteInPieces(opened, {
    format: OK_INTERNAL_CLIPBOARD_MIME,
    data: markdown,
    arrives: markdown,
  });

  await userEvent.keyboard(UNDO);
  expect(opened.read()).toEqual(before);

  await userEvent.keyboard(REDO_KEYS[0].press);
  expect(opened.read()).toEqual(before);
  expect(Math.max(...messages)).toBeLessThan(LOCAL_COLLABORATION_MESSAGE_BYTE_LIMIT);

  await userEvent.keyboard(UNDO);
  expect(opened.read()).toEqual(start);
});

test('Letters typed after a very large formatted paste in the Markdown editor land behind it', async () => {
  const opened = openMarkdownEditor();
  await userEvent.click(opened.surface);
  await userEvent.keyboard('{ControlOrMeta>}{Home}{/ControlOrMeta}');

  await pasteVeryLargePage(opened);
  await userEvent.keyboard('typed next');

  expect(opened.read().shared).toMatch(/pasted\ntyped nextMeeting notes\n$/);
  expect(opened.read().shown).toBe(opened.read().shared);
});

test('A cursor that the person moves during a very large formatted paste in the Markdown editor stays there', async () => {
  const opened = openMarkdownEditor();
  await userEvent.click(opened.surface);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}');

  await pasteVeryLargePage(opened, () =>
    getMarkdownSourceViewForDoc(opened.page.documentPath)?.dispatch({ selection: { anchor: 0 } }),
  );
  await userEvent.keyboard('typed next ');

  expect(opened.read().shared).toMatch(/^typed next Meeting notes\npasted /);
});

test.each(EDITORS.flatMap((editor) => REDO_KEYS.map((redo) => ({ ...editor, ...redo }))))(
  '$keys in the $name editor brings back typing that Undo removed',
  async ({ open, press }) => {
    const opened = open();
    await typeAtEnd(opened, ' mine');
    const typed = opened.read();
    expect(typed.shown).toContain(' mine');

    await userEvent.keyboard(UNDO);
    expect(opened.read().shown).not.toContain('mine');

    await userEvent.keyboard(press);
    expect(opened.read()).toEqual(typed);
  },
);

test('Redo in the visual editor with Caps Lock on and nothing to redo leaves the page as it is', async () => {
  const opened = openVisualEditor();
  await typeAtEnd(opened, ' mine');
  const typed = opened.read();

  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');

  expect(opened.read()).toEqual(typed);
});

test.each(EDITORS)(
  'Undo and Redo in the $name editor bring back nothing a restored version replaced',
  async ({ open }) => {
    const opened = open();
    await typeAtEnd(opened, ' mine');
    applyRemoteChange(opened.page.ydoc, (remote) => replaceRawBody(remote, 'An older version\n'));
    const restored = opened.read();
    expect(restored.shown.trim()).toBe('An older version');

    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(restored);
    await userEvent.keyboard(REDO_KEYS[0].press);
    expect(opened.read()).toEqual(restored);

    await typeAtEnd(opened, ' again');
    expect(opened.read().shared).toContain(' again');
    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(restored);
  },
);

test('Undo in the visual editor puts the caret back where the step began, and Redo where it ended', async () => {
  const visual = openVisualEditor('Meeting notes\n\nAgenda\n');
  const undoManager = readUndoManager(visual.editor);
  if (undoManager === null) throw new Error('The visual editor has no Undo');
  undoManager.captureTimeout = Number.POSITIVE_INFINITY;
  await userEvent.click(visual.surface);
  visual.editor.commands.setTextSelection('Meeting notes'.length + 1);
  await userEvent.keyboard('{Enter}Budget');
  expect(visual.read().shown).toBe('Meeting notes\nBudget\nAgenda');

  await userEvent.keyboard(UNDO);
  await userEvent.keyboard(REDO_KEYS[0].press);
  await userEvent.keyboard('s');
  expect(visual.read().shown).toBe('Meeting notes\nBudgets\nAgenda');

  await userEvent.keyboard(UNDO);
  await userEvent.keyboard(UNDO);
  await userEvent.keyboard('!');
  expect(visual.read()).toEqual({
    shown: 'Meeting notes!\nAgenda',
    shared: 'Meeting notes!\nAgenda',
  });
});

test('Undo keeps working in the visual editor after a plugin is added and removed', async () => {
  const opened = openVisualEditor();
  const before = opened.read();
  const added = new PluginKey('added-while-open');

  opened.editor.registerPlugin(new Plugin({ key: added }));
  await typeAtEnd(opened, ' mine');
  opened.editor.unregisterPlugin(added);
  await userEvent.keyboard(UNDO);

  expect(opened.read()).toEqual(before);
});

const button = (name: string) => screen.getByRole('button', { name, exact: true });

function showProperties({ page }: OpenEditor): void {
  renderWithPersonalSettings(
    createElement(
      PropertyProvider,
      null,
      ...['pane beside', 'pane'].map((pane) =>
        createElement(
          'div',
          { key: pane, 'data-pane-action-mount': pane },
          createElement(AddPropertiesButton, { onAddProperty: () => {} }),
        ),
      ),
      createElement(
        'section',
        { 'data-editor-pane-id': 'pane' },
        createElement(PropertyPanel, { provider: page.provider }),
      ),
    ),
  );
}

describe('Undo and Redo pressed while the keyboard is in Properties', () => {
  test('leave the page alone after a property was removed with Enter, and work again once the keyboard is on nothing', async () => {
    const opened = openVisualEditor('---\nstatus: draft\nowner: Ana\n---\nMeeting notes\n');
    showProperties(opened);
    const before = opened.read();
    await typeAtEnd(opened, ' mine');
    const typed = opened.read();
    expect(typed.shown).toContain(' mine');
    const next = button('Drag owner to reorder');

    button('Remove status').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(next).toHaveFocus();
    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(typed);
    await expect.element(next).toHaveFocus();

    next.element().blur();
    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(before);

    next.element().focus();
    await userEvent.keyboard(REDO_KEYS[0].press);
    expect(opened.read()).toEqual(before);
  });

  test('take back what was typed in a text field there, and nothing in the page after that', async () => {
    const opened = openVisualEditor('---\nowner: Ana\n---\nMeeting notes\n');
    showProperties(opened);
    await typeAtEnd(opened, ' mine');
    const typed = opened.read();
    expect(typed.shown).toContain(' mine');
    const field = screen.getByRole('textbox', { name: 'owner value', exact: true });
    await field.click();
    await userEvent.keyboard('{End}!');
    await expect.element(field).toHaveValue('Ana!');

    await userEvent.keyboard(UNDO);
    await expect.element(field).toHaveValue('Ana');
    await userEvent.keyboard(UNDO);

    expect(opened.read()).toEqual(typed);
    await expect.element(field).toHaveFocus();
  });

  test('leave the page alone after its only property was removed, from the control that adds one to that page', async () => {
    const opened = openVisualEditor('---\nstatus: draft\n---\nMeeting notes\n');
    showProperties(opened);
    await typeAtEnd(opened, ' mine');
    const typed = opened.read();
    expect(typed.shown).toContain(' mine');

    await button('Remove status').click();
    await expect.element(button('Add properties').nth(1)).toHaveFocus();
    await userEvent.keyboard(UNDO);

    expect(opened.read()).toEqual(typed);
  });
});

describe('Undo of older steps after a change to the line was taken back', () => {
  function openWithSteps() {
    const { page, editor, surface, read } = openVisualEditor();
    const undoManager = readUndoManager(editor);
    if (undoManager === null) throw new Error('The visual editor has no Undo');
    undoManager.captureTimeout = Number.POSITIVE_INFINITY;
    return {
      page,
      read,
      click: () => userEvent.click(surface),
      caretBefore: (words: string) => editor.commands.setTextSelection(textPosition(editor, words)),
      async step(keys: string) {
        await userEvent.keyboard(keys);
        undoManager.stopCapturing();
      },
    };
  }

  test('brings back every letter of the line', async () => {
    const { read, click, caretBefore, step } = openWithSteps();
    await click();
    caretBefore('ing notes');
    await step('s and greet');
    await step('{Delete}');
    await userEvent.keyboard(UNDO);
    await step('{Home}## ');

    await userEvent.keyboard(UNDO);
    expect(read()).toEqual({
      shown: 'Meets and greeting notes',
      shared: 'Meets and greeting notes',
    });
    await userEvent.keyboard(UNDO);

    expect(read()).toEqual({ shown: 'Meeting notes', shared: 'Meeting notes' });
  });

  test('leaves the word that someone else typed right behind', async () => {
    const { page, read, click, step } = openWithSteps();
    await click();
    await step('{End} tomorrow');
    applyRemoteChange(page.ydoc, (remote) =>
      appendToParagraph(remote.getXmlFragment('default'), 0, ' at noon'),
    );
    await step('{Home}## ');
    await userEvent.keyboard(UNDO);
    expect(read().shown).toBe('Meeting notes tomorrow at noon');

    await userEvent.keyboard(UNDO);

    expect(read()).toEqual({ shown: 'Meeting notes at noon', shared: 'Meeting notes at noon' });
  });

  test('saves the page that the screen shows', async () => {
    const { page, read, click, caretBefore, step } = openWithSteps();
    applyRemoteChange(page.ydoc, (remote) =>
      serverRewrites(remote, 'Meeting notes\n\nTickets until noon\n'),
    );
    const before = read();
    await click();
    caretBefore('noon');
    await step('{Shift>}{ArrowRight>4}{/Shift}{Backspace}');
    await userEvent.keyboard(UNDO);
    caretBefore('on');
    await step('{Shift>}{ArrowRight>2}{/Shift}{Backspace}');
    expect(read().shown).toBe('Meeting notes\nTickets until no');
    await step('{Home}## ');

    await userEvent.keyboard(UNDO);
    await userEvent.keyboard(UNDO);

    const saved = new Y.Doc();
    Y.applyUpdate(saved, Y.encodeStateAsUpdate(page.ydoc));
    expect(read()).toEqual(before);
    expect(String(saved.getXmlFragment('default'))).toBe(String(page.fragment));
  });
});

describe('coming back to the Markdown editor from the visual editor', () => {
  test('Undo leaves words typed before the switch alone once the visual editor changed the page', async () => {
    const opened = openMarkdownEditor();
    await typeAtEnd(opened, '\nTyped before the switch');
    opened.showVisualEditor(true);
    applyRemoteChange(opened.page.ydoc, (remote) =>
      serverRewrites(remote, `${remote.getText('source')}\n\nAdded in the visual editor\n`),
    );
    opened.showVisualEditor(false);
    const returned = opened.read();
    expect(returned.shown).toContain('Typed before the switch');
    expect(returned.shown).toContain('Added in the visual editor');

    await userEvent.click(opened.surface);
    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(returned);

    await typeAtEnd(opened, 'mine');
    expect(opened.read().shared).toContain('mine');
    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(returned);
  });

  test('Undo still takes back earlier typing after a look at an unchanged page', async () => {
    const opened = openMarkdownEditor();
    const before = opened.read();
    await typeAtEnd(opened, 'mine');
    opened.showVisualEditor(true);
    opened.showVisualEditor(false);

    await userEvent.click(opened.surface);
    await userEvent.keyboard(UNDO);

    expect(opened.read()).toEqual(before);
  });
});
