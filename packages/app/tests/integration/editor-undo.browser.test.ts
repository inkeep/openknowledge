import { bindFrontmatterDoc, MAX_FM_REGION_BYTES } from '@inkeep/openknowledge-core';
import { markReplaced, markRestored } from '@inkeep/openknowledge-core/bridge';
import { Editor, isMacOS } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { createElement, type ReactElement } from 'react';
import { assert, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { cdp, page as screen, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { composeAndWriteRawBody, replaceRawBody } from '../../../server/src/bridge-intake.ts';
import { AddPropertiesButton } from '../../src/components/AddPropertiesButton';
import { PropertyProvider } from '../../src/components/PropertyContext';
import { PropertyPanel } from '../../src/components/PropertyPanel';
import { Dialog, DialogContent, DialogTitle } from '../../src/components/ui/base-dialog';
import { Popover, PopoverContent, PopoverTrigger } from '../../src/components/ui/base-popover';
import {
  joinQuickChangesIntoOneUndoStep,
  readUndoManager,
  textPosition,
} from '../../src/editor/editor-rig.test-helper';
import { getMarkdownSourceViewForDoc } from '../../src/editor/full-page-cm-views';
import { listenForPageHistory } from '../../src/editor/page-history';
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
import { installTextHistoryGuard } from '../../src/lib/text-history-guard';
import { renderWithPersonalSettings } from '../../src/test-utils/personal-settings.test-helper';
import { withEmptyFileList } from '../browser/editor-files.test-helper';

withEmptyFileList();
beforeEach(installTextHistoryGuard);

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

function openVisualEditor(
  markdown = START,
  holdUntilServerHasEdits?: (resume: (mayWrite: boolean) => void) => boolean,
): OpenEditor & { readonly editor: Editor } {
  const page = seededPage(markdown);
  const editor = new Editor(
    buildPatternDConstructorOptions({
      provider: page.provider,
      clipboard: fakeClipboard,
      ctorStart: 0,
      holdUntilServerHasEdits,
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

function openMarkdownEditor(
  markdown = START,
): OpenEditor & { showVisualEditor(visual: boolean): void } {
  const page = seededPage(markdown);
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

async function typeAtEndInOneStep({ surface }: OpenEditor, text: string): Promise<void> {
  await userEvent.click(surface);
  await userEvent.keyboard('{ControlOrMeta>}{End}{/ControlOrMeta}');
  if (text.startsWith('\n')) await userEvent.keyboard('{Enter}');
  await cdp().send('Input.insertText', { text: text.replace(/^\n/, '') });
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

    await typeAtEndInOneStep(opened, ' mine');
    expect(opened.read().shown).toContain(' mine');
    expect(opened.read().shared).toContain(' mine');

    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(before);

    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(before);
  },
);

test('A very large formatted paste into the Markdown editor is one change to the page, and one Undo brings back what it replaced', async () => {
  const opened = openMarkdownEditor('Meeting notes\r\nAgenda\r\n');
  const before = opened.read();
  expect(before.shared).toContain('\r\n');
  await userEvent.click(opened.surface);
  await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
  let changes = 0;
  opened.page.ydoc.on('update', () => {
    changes += 1;
  });

  const paragraphs = Array.from({ length: 80 }, () => 'pasted 😀 '.repeat(800).trim());
  const markdown = `${paragraphs.join('\n\n')}\n`;
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/html', paragraphs.map((text) => `<p>${text}</p>`).join(''));
  opened.surface.dispatchEvent(
    new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }),
  );
  const pasted = opened.read();
  expect(pasted).toEqual({ shown: markdown, shared: markdown.replaceAll('\n', '\r\n') });
  expect(changes).toBe(1);

  await userEvent.keyboard(UNDO);
  expect(opened.read()).toEqual(before);

  await userEvent.keyboard(REDO_KEYS[0].press);
  expect(opened.read()).toEqual(pasted);
});

test.each(EDITORS.flatMap((editor) => REDO_KEYS.map((redo) => ({ ...editor, ...redo }))))(
  '$keys in the $name editor brings back typing that Undo removed',
  async ({ open, press }) => {
    const opened = open();
    await typeAtEndInOneStep(opened, ' mine');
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
  await typeAtEndInOneStep(opened, ' mine');
  const typed = opened.read();

  await userEvent.keyboard('{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}');

  expect(opened.read()).toEqual(typed);
});

test.each([
  {
    change: 'keeps the edited paragraph',
    replacement: 'Agent intro\n\nMeeting notes mine\n',
    afterUndo: 'Agent intro\nMeeting notes',
  },
  {
    change: 'rewrites the edited paragraph',
    replacement: 'Something else\n',
    afterUndo: 'Something else',
  },
])('visual Undo after an agent replacement that $change', async ({ replacement, afterUndo }) => {
  const opened = openVisualEditor();
  await typeAtEndInOneStep(opened, ' mine');
  expect(opened.read().shared).toBe('Meeting notes mine');
  applyRemoteChange(opened.page.ydoc, (server) => {
    replaceRawBody(server, replacement);
    markReplaced(server);
  });
  await userEvent.keyboard(UNDO);
  expect(opened.read()).toEqual({ shown: afterUndo, shared: afterUndo });
});

test('a replacement removes only the affected visual steps from mixed history', async () => {
  const opened = openVisualEditor('First\n\nLast\n');
  await userEvent.click(opened.surface);
  opened.editor.commands.setTextSelection('First'.length + 1);
  await cdp().send('Input.insertText', { text: ' mine' });
  const history = readUndoManager(opened.editor);
  assert(history);
  history.stopCapturing();
  await typeAtEndInOneStep(opened, ' too');
  expect(opened.read().shared).toBe('First mine\nLast too');
  applyRemoteChange(opened.page.ydoc, (server) => {
    replaceRawBody(server, 'First mine\n\nOther\n');
    markReplaced(server);
  });
  await userEvent.keyboard(UNDO);
  expect(opened.read()).toEqual({ shown: 'First\nOther', shared: 'First\nOther' });
  await userEvent.keyboard(REDO_KEYS[0].press);
  expect(opened.read()).toEqual({ shown: 'First mine\nOther', shared: 'First mine\nOther' });
});

test('an intro received together with a peer edit keeps Undo in the paragraph the agent kept', async () => {
  const opened = openVisualEditor();
  await typeAtEndInOneStep(opened, ' mine');
  const remote = new Y.Doc();
  const local = opened.page.ydoc;
  Y.applyUpdate(remote, Y.encodeStateAsUpdate(local));
  remote.transact(() => {
    replaceRawBody(remote, 'Intro\n\nMeeting notes mine\n');
    markReplaced(remote);
  });
  appendToParagraph(remote.getXmlFragment('default'), 1, ' theirs');
  Y.applyUpdate(local, Y.encodeStateAsUpdate(remote, Y.encodeStateVector(local)));
  remote.destroy();
  await userEvent.keyboard(UNDO);
  expect(opened.read().shared).toBe('Intro\nMeeting notes theirs');
});

test('Undo follows typing into a restored paragraph after a replacement keeps it', async () => {
  const opened = openVisualEditor('Intro\n\nMeeting notes\n');
  await typeAtEndInOneStep(opened, ' mine');
  readUndoManager(opened.editor)?.stopCapturing();
  const doc = opened.editor.state.doc;
  opened.editor.commands.deleteRange({ from: doc.child(0).nodeSize, to: doc.content.size });
  expect(opened.read().shared).toBe('Intro');
  await userEvent.keyboard(UNDO);
  expect(opened.read().shared).toBe('Intro\nMeeting notes mine');
  applyRemoteChange(opened.page.ydoc, (server) => {
    replaceRawBody(server, 'New intro\n\nMeeting notes mine\n');
    markReplaced(server);
  });
  await userEvent.keyboard(UNDO);
  expect(opened.read().shared).toBe('New intro\nMeeting notes');
});

test.each([
  ['Intro\n\nMeeting notes\n', 'Intro\nMeeting notes mine'],
  ['Rewritten\n', 'Rewritten'],
])(
  'a replacement with %s respects existing Redo only in an unchanged paragraph',
  async (source, expected) => {
    const opened = openVisualEditor();
    await typeAtEndInOneStep(opened, ' mine');
    await userEvent.keyboard(UNDO);
    applyRemoteChange(opened.page.ydoc, (server) => {
      replaceRawBody(server, source);
      markReplaced(server);
    });
    await userEvent.keyboard(REDO_KEYS[0].press);
    expect(opened.read().shared).toBe(expected);
  },
);

const STEPS_BEFORE_A_RESTORE = [
  {
    step: 'typing',
    version: 'An older version\n',
    take: (opened: OpenEditor) => typeAtEndInOneStep(opened, ' mine'),
  },
  {
    step: 'a deletion',
    version: START,
    take: async ({ surface }: OpenEditor) => {
      await userEvent.click(surface);
      await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}{Backspace}');
    },
  },
];

test.each(
  EDITORS.flatMap((editor) => STEPS_BEFORE_A_RESTORE.map((before) => ({ ...editor, ...before }))),
)(
  'Undo and Redo of $step in the $name editor change nothing once an earlier version is restored',
  async ({ open, version, take }) => {
    const opened = open();
    const untouched = opened.read();
    await take(opened);
    expect(opened.read().shared).not.toBe(untouched.shared);
    applyRemoteChange(opened.page.ydoc, (server) => {
      replaceRawBody(server, version);
      markRestored(server);
    });
    const restored = opened.read();
    expect(restored.shown.trim()).toBe(version.trim());

    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(restored);
    await userEvent.keyboard(REDO_KEYS[0].press);
    expect(opened.read()).toEqual(restored);

    await typeAtEndInOneStep(opened, ' again');
    expect(opened.read().shared).toContain(' again');
    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(restored);
  },
);

test('Undo in the visual editor puts the caret back where the step began, and Redo where it ended', async () => {
  const visual = openVisualEditor('Meeting notes\n\nAgenda\n');
  joinQuickChangesIntoOneUndoStep(visual.editor);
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

test('Undo leaves the caret where it is when a tool has described my picture in a callout anew since', async () => {
  const page = '> [!TIP] West\n> Before <img src="map.png" alt="Map" /> after\n\nMeeting notes\n';
  const { editor, page: shared, surface, read } = openVisualEditor(page);
  let picture = -1;
  editor.state.doc.descendants((node, pos) => {
    if (node.type.name === 'jsxInline') picture = pos;
  });
  const { attrs } = editor.state.doc.nodeAt(picture) ?? {};
  editor.commands.setNodeSelection(picture);
  editor.view.dispatch(
    editor.state.tr.setNodeMarkup(picture, null, {
      ...attrs,
      props: { ...attrs?.props, alt: 'Harbor' },
      sourceDirty: true,
    }),
  );
  applyRemoteChange(shared.ydoc, (remote) =>
    serverRewrites(remote, page.replace('"Map"', '"Beach"')),
  );
  await userEvent.click(surface);
  editor.commands.setTextSelection(textPosition(editor, 'Meeting notes'));

  await userEvent.keyboard(UNDO);
  await userEvent.keyboard('Q');

  expect(read().shown).toBe('QMeeting notes');
  expect(editor.state.doc.nodeAt(picture)?.attrs.props.alt).toBe('Beach');
});

test.each(['![map](map.png)', '---', '``` ', '- ', '1. ', '[x] ', '> ', '```ts{Enter}'])(
  'Undo separates the shortcut "%s" from typing on either side',
  async (keys) => {
    const text = keys.replace('{Enter}', '');
    const { editor, read } = openVisualEditor();
    joinQuickChangesIntoOneUndoStep(editor);
    editor.view.focus();
    await userEvent.keyboard(`{End}{Enter}${keys.replace('[', '[[')}`);
    const converted = editor.state.doc;
    expect(converted.textContent).toBe('Meeting notes');

    await userEvent.keyboard('a');
    await userEvent.keyboard(UNDO);
    expect(editor.state.doc.eq(converted)).toBe(true);
    await userEvent.keyboard(UNDO);
    await userEvent.keyboard('!');
    expect(read().shown).toBe(`Meeting notes\n${text}!`);
  },
);

test('Undo restores the spaced divider signs and keeps an edit above them', async () => {
  const { editor, page, read } = openVisualEditor();
  joinQuickChangesIntoOneUndoStep(editor);
  editor.view.focus();
  await userEvent.keyboard('{End}{Enter}* * ');
  applyRemoteChange(page.ydoc, (remote) =>
    appendToParagraph(remote.getXmlFragment('default'), 0, ' today'),
  );
  await userEvent.keyboard('*{Enter}');
  const divided = editor.state.doc;
  expect(divided.child(1).type.name).toBe('thematicBreak');

  await userEvent.keyboard('a');
  await userEvent.keyboard(UNDO);
  expect(editor.state.doc.eq(divided)).toBe(true);
  await userEvent.keyboard(UNDO);
  expect(editor.state.doc.childCount).toBe(2);
  expect(read().shown).toBe('Meeting notes today\n* * *');
  await userEvent.keyboard(REDO_KEYS[0].press);
  expect(editor.state.doc.eq(divided)).toBe(true);
});

test('Undo restores the whole composition when committing it makes text bold', async () => {
  const { editor } = openVisualEditor();
  joinQuickChangesIntoOneUndoStep(editor);
  editor.view.focus();
  await userEvent.keyboard('{End}{Enter}');
  for (const text of ['**か', '**漢字**']) {
    await cdp().send('Input.imeSetComposition', {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  }
  expect(editor.state.doc.lastChild?.textContent).toBe('**漢字**');
  await cdp().send('Input.insertText', { text: '**漢字**' });
  await expect.poll(() => editor.state.doc.lastChild?.textContent).toBe('漢字');
  await userEvent.keyboard('!');
  await userEvent.keyboard(UNDO);
  expect(editor.state.doc.lastChild?.textContent).toBe('漢字');

  await userEvent.keyboard(UNDO);
  expect(editor.state.doc.lastChild?.textContent).toBe('**漢字**');
  await userEvent.keyboard(UNDO);
  expect(editor.state.doc.textContent).toBe('Meeting notes');
});

test('Undo leaves the caret after a closing star typed over a selection', async () => {
  const { editor, read } = openVisualEditor();
  joinQuickChangesIntoOneUndoStep(editor);
  editor.view.focus();
  await userEvent.keyboard('{End} **east*xx{Shift>}{ArrowLeft>2}{/Shift}*');
  expect(read().shown).toBe('Meeting notes east');

  await userEvent.keyboard(UNDO);
  await userEvent.keyboard('!');
  expect(read().shown).toBe('Meeting notes **east**!');
});

function propertiesOf({ page }: OpenEditor): ReturnType<typeof bindFrontmatterDoc> {
  const properties = bindFrontmatterDoc(page.provider);
  onTestFinished(() => properties.dispose());
  return properties;
}

describe('a property edit is a step of its own in the history of the visual editor', () => {
  test('Undo and Redo step through typing and property edits in the order they were made, and leave the caret alone', async () => {
    const visual = openVisualEditor('---\nstatus: draft\n---\nMeeting notes\n');
    joinQuickChangesIntoOneUndoStep(visual.editor);
    const properties = propertiesOf(visual);
    const state = () => ({ text: visual.read().shown, properties: properties.current().map });

    await typeAtEndInOneStep(visual, ' first');
    properties.patch({ status: null });
    properties.patch({ owner: 'Ana' });
    await typeAtEndInOneStep(visual, ' last');
    const steps = [
      { text: 'Meeting notes', properties: { status: 'draft' } },
      { text: 'Meeting notes first', properties: { status: 'draft' } },
      { text: 'Meeting notes first', properties: {} },
      { text: 'Meeting notes first', properties: { owner: 'Ana' } },
      { text: 'Meeting notes first last', properties: { owner: 'Ana' } },
    ];
    expect(state()).toEqual(steps[4]);

    await userEvent.keyboard(UNDO);
    expect(state()).toEqual(steps[3]);
    const caret = visual.editor.state.selection.anchor;
    await userEvent.keyboard(UNDO);
    expect(state()).toEqual(steps[2]);
    await userEvent.keyboard(UNDO);
    expect(state()).toEqual(steps[1]);
    expect(visual.editor.state.selection.anchor).toBe(caret);
    await userEvent.keyboard(UNDO);
    expect(state()).toEqual(steps[0]);

    for (const step of steps.slice(1)) {
      await userEvent.keyboard(REDO_KEYS[0].press);
      expect(state()).toEqual(step);
    }
  });

  test('Undo and Redo of property edits change nothing once an earlier version is restored', async () => {
    const visual = openVisualEditor('---\nstatus: draft\n---\nMeeting notes\n');
    const properties = propertiesOf(visual);
    const source = visual.page.ydoc.getText('source');
    await userEvent.click(visual.surface);
    properties.patch({ owner: 'Ana' });
    properties.patch({ status: 'final' });
    await userEvent.keyboard(UNDO);
    expect(properties.current().map).toEqual({ status: 'draft', owner: 'Ana' });
    const version = '---\nstatus: draft\nowner: Ana\n---\nAn older version\n';
    applyRemoteChange(visual.page.ydoc, (server) => {
      replaceRawBody(server, version);
      markRestored(server);
    });

    await userEvent.keyboard(REDO_KEYS[0].press);
    expect(source.toString()).toBe(version);
    await userEvent.keyboard(UNDO);
    expect(source.toString()).toBe(version);
  });

  test('Undo passes over typing that someone else deleted and takes back the property edit before it, beside what they changed', async () => {
    const visual = openVisualEditor('---\nstatus: draft\ntitle: Mine\n---\nMeeting notes\n');
    const properties = propertiesOf(visual);
    properties.patch({ status: null });
    await typeAtEndInOneStep(visual, ' mine');
    applyRemoteChange(visual.page.ydoc, (remote) =>
      composeAndWriteRawBody(remote, '---\ntitle: Theirs\n---\nMeeting notes\n', 'agent'),
    );
    expect(visual.read().shown).toBe('Meeting notes');

    await userEvent.keyboard(UNDO);

    expect(visual.page.ydoc.getText('source').toString()).toBe(
      '---\nstatus: draft\ntitle: Theirs\n---\nMeeting notes\n',
    );
  });

  test('Undo leaves both the page and the typing before it alone when someone else changed the same property, and the next Undo takes the typing', async () => {
    const visual = openVisualEditor('---\nstatus: draft\n---\nMeeting notes\n');
    joinQuickChangesIntoOneUndoStep(visual.editor);
    const properties = propertiesOf(visual);
    await typeAtEndInOneStep(visual, ' mine');
    properties.patch({ owner: 'Ana' });
    applyRemoteChange(visual.page.ydoc, (remote) => {
      const theirs = bindFrontmatterDoc({ document: remote, on: () => {}, off: () => {} });
      theirs.patch({ owner: 'Bo' });
      theirs.dispose();
    });
    const changed = visual.page.ydoc.getText('source').toString();

    await userEvent.keyboard(UNDO);

    expect(visual.page.ydoc.getText('source').toString()).toBe(changed);
    expect(properties.current().map).toEqual({ status: 'draft', owner: 'Bo' });
    expect(visual.read().shown).toBe('Meeting notes mine');

    await userEvent.keyboard(UNDO);
    expect(properties.current().map).toEqual({ status: 'draft', owner: 'Bo' });
    expect(visual.read().shown).toBe('Meeting notes');
  });

  test('Undo that would make the properties too large writes nothing, and does it once there is room', async () => {
    const half = MAX_FM_REGION_BYTES / 2;
    const visual = openVisualEditor(
      `---\nstatus: ${'a'.repeat(half)}\nowner: Ana\n---\nMeeting notes\n`,
    );
    const properties = propertiesOf(visual);
    const original = properties.current().map;
    const theyLeave = (block: string) =>
      applyRemoteChange(visual.page.ydoc, (remote) =>
        composeAndWriteRawBody(remote, `---\n${block}\n---\nMeeting notes\n`, 'agent'),
      );
    properties.patch({ status: null });
    theyLeave(`owner: Ana\nnotes: ${'b'.repeat(half)}`);
    await userEvent.click(visual.surface);

    await userEvent.keyboard(UNDO);
    expect(Object.keys(properties.current().map)).toEqual(['owner', 'notes']);

    theyLeave('owner: Ana');
    await userEvent.keyboard(UNDO);
    expect(properties.current().map).toEqual(original);
  });

  describe('while Undo or Redo waits for the server to bring back the only property', () => {
    const TOO = ' too';
    const REDO = REDO_KEYS[0].press;
    const START = 'Meeting notes';
    const MINE = 'Meeting notes mine';
    const DRAFT = { status: 'draft' };
    const NONE = {};

    function openPageThatWaits(markdown: string) {
      const resumes: ((mayWrite: boolean) => void)[] = [];
      const visual = openVisualEditor(markdown, (resume) => {
        resumes.push(resume);
        return true;
      });
      joinQuickChangesIntoOneUndoStep(visual.editor);
      const panel = propertiesOf(visual);
      return {
        visual,
        panel,
        state: () => ({ text: visual.read().shown, properties: panel.current().map }),
        resume: (mayWrite: boolean) => resumes.at(-1)?.(mayWrite),
      };
    }

    test.each([
      { keys: [UNDO], shown: [MINE, DRAFT], redone: [MINE, NONE] },
      { keys: [UNDO, UNDO], shown: [START, DRAFT], redone: [MINE, DRAFT] },
      { keys: [UNDO, UNDO, TOO], shown: [`${START}${TOO}`, DRAFT] },
      { keys: [UNDO, TOO], shown: [`${MINE}${TOO}`, DRAFT] },
      { keys: [UNDO, TOO, REDO], shown: [`${MINE}${TOO}`, DRAFT] },
      { keys: [UNDO, TOO, UNDO], shown: [MINE, DRAFT], redone: [`${MINE}${TOO}`, DRAFT] },
      { keys: [UNDO, UNDO, REDO], shown: [MINE, DRAFT], redone: [MINE, NONE] },
      { keys: [UNDO, REDO], shown: [MINE, NONE] },
      { keys: [UNDO, UNDO, REDO, REDO], shown: [MINE, NONE] },
      { keys: [UNDO, REDO, UNDO], shown: [MINE, DRAFT], redone: [MINE, NONE] },
    ])(
      '$keys change the text at once and the property as they would without a wait, and Redo goes on from there',
      async ({ keys, shown: [text, properties], redone = [text, properties] }) => {
        const page = openPageThatWaits('---\nstatus: draft\n---\nMeeting notes\n');
        await typeAtEndInOneStep(page.visual, ' mine');
        page.panel.patch({ status: null });

        for (const key of keys) await userEvent.keyboard(key);
        expect(page.state()).toEqual({ text, properties: NONE });

        page.resume(true);
        expect(page.state()).toEqual({ text, properties });

        await userEvent.keyboard(REDO);
        expect(page.state()).toEqual({ text: redone[0], properties: redone[1] });
      },
    );

    test('typing after a Redo that waits stays, and Undo then steps back through both', async () => {
      const page = openPageThatWaits('Meeting notes\n');
      await typeAtEndInOneStep(page.visual, ' mine');
      page.panel.patch({ status: 'draft' });

      await userEvent.keyboard(UNDO);
      await userEvent.keyboard(REDO);
      await userEvent.keyboard(TOO);
      page.resume(true);
      const [both, property, text, start] = [
        { text: 'Meeting notes mine too', properties: { status: 'draft' } },
        { text: 'Meeting notes mine', properties: { status: 'draft' } },
        { text: 'Meeting notes mine', properties: {} },
        { text: 'Meeting notes', properties: {} },
      ];
      expect(page.state()).toEqual(both);
      for (const step of [property, text, start]) {
        await userEvent.keyboard(UNDO);
        expect(page.state()).toEqual(step);
      }
    });

    test('the next key does the one that waits first once nothing holds it, and a late answer does nothing more', async () => {
      const answers = [true, false];
      const resumes: ((mayWrite: boolean) => void)[] = [];
      const visual = openVisualEditor('---\nstatus: draft\n---\nMeeting notes\n', (resume) => {
        resumes.push(resume);
        return answers.shift() ?? false;
      });
      const panel = propertiesOf(visual);
      await typeAtEndInOneStep(visual, ' mine');
      panel.patch({ status: null });

      await userEvent.keyboard(UNDO);
      expect(panel.current().map).toEqual({});
      await userEvent.keyboard(UNDO);
      const both = '---\nstatus: draft\n---\nMeeting notes';
      const source = () => visual.page.ydoc.getText('source').toString();
      expect(source()).toContain(both);
      expect(visual.read().shown).toBe('Meeting notes');

      panel.patch({ status: null });
      resumes[0](true);
      expect(panel.current().map).toEqual({});
    });

    test('two property edits come back with one answer, and behind a newer word when the right to edit went and returned', async () => {
      const page = openPageThatWaits('---\nstatus: draft\n---\nMeeting notes\n');
      page.panel.patch({ status: 'done' });
      page.panel.patch({ status: null });

      await userEvent.click(page.visual.surface);
      await userEvent.keyboard(UNDO);
      await userEvent.keyboard(UNDO);
      await typeAtEndInOneStep(page.visual, TOO);
      page.resume(false);
      expect(page.state()).toEqual({ text: `${START}${TOO}`, properties: NONE });

      await userEvent.keyboard(UNDO);
      expect(page.state()).toEqual({ text: START, properties: NONE });
      await userEvent.keyboard(UNDO);
      await userEvent.keyboard(UNDO);
      page.resume(true);
      expect(page.state().properties).toEqual(DRAFT);
      await userEvent.keyboard(REDO);
      expect(page.state().properties).toEqual({ status: 'done' });
    });

    test('a restored version keeps its properties', async () => {
      const page = openPageThatWaits('---\nstatus: draft\n---\nMeeting notes\n');
      page.panel.patch({ status: null });
      await userEvent.click(page.visual.surface);
      await userEvent.keyboard(UNDO);

      markRestored(page.visual.page.ydoc);
      page.resume(true);
      expect(page.state().properties).toEqual({});
    });
  });

  test('the browser running its own Undo from a text field that holds no typing steps through the page history', async () => {
    const visual = openVisualEditor('---\nstatus: draft\n---\nMeeting notes\n');
    const properties = propertiesOf(visual);
    await typeAtEndInOneStep(visual, ' mine');
    properties.patch({ status: null });
    const field = document.createElement('input');
    document.body.append(field);
    onTestFinished(() => field.remove());
    await userEvent.click(field);

    await userEvent.keyboard(UNDO);

    expect(properties.current().map).toEqual({ status: 'draft' });
    expect(visual.read().shown).toBe('Meeting notes mine');
  });
});

test('Undo pressed on a control in Comments leaves the page alone', async () => {
  const opened = openVisualEditor('Meeting notes\n');
  await typeAtEndInOneStep(opened, ' mine');
  const typed = opened.read();
  const comments = document.createElement('section');
  comments.dataset.commentsState = 'ready';
  const control = document.createElement('button');
  comments.append(control);
  document.body.append(comments);
  onTestFinished(() => comments.remove());

  control.focus();
  await userEvent.keyboard(UNDO);
  expect(opened.read()).toEqual(typed);

  await userEvent.click(opened.surface);
  await userEvent.keyboard(UNDO);
  expect(opened.read().shown).toBe('Meeting notes');
});

test('Undo keeps working in the visual editor after a plugin is added and removed', async () => {
  const opened = openVisualEditor();
  const before = opened.read();
  const added = new PluginKey('added-while-open');

  opened.editor.registerPlugin(new Plugin({ key: added }));
  await typeAtEndInOneStep(opened, ' mine');
  opened.editor.unregisterPlugin(added);
  await userEvent.keyboard(UNDO);

  expect(opened.read()).toEqual(before);
});

const button = (name: string) => screen.getByRole('button', { name, exact: true });

function showProperties({
  page,
  surface,
  editor,
}: OpenEditor & { readonly editor?: Editor }): void {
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
        {
          'data-editor-pane-id': 'pane',
          'data-editor-pane-focused': true,
          'data-testid': 'editor-scroll-container',
        },
        createElement(PropertyPanel, { provider: page.provider }),
      ),
    ),
  );
  if (editor) {
    const scroll = screen.getByTestId('editor-scroll-container').element();
    assert.instanceOf(scroll, HTMLElement);
    scroll.append(surface);
    onTestFinished(listenForPageHistory(scroll, editor));
  }
}

describe('Undo and Redo pressed while the keyboard is in Properties', () => {
  test('restore a property removed with Enter and include typing when the keyboard is on nothing', async () => {
    const opened = openVisualEditor('---\nstatus: draft\nowner: Ana\n---\nMeeting notes\n');
    showProperties(opened);
    const before = opened.read();
    await typeAtEndInOneStep(opened, ' mine');
    const typed = opened.read();
    expect(typed.shown).toContain(' mine');
    const next = button('Drag owner to reorder');

    button('Remove status').element().focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(next).toHaveFocus();
    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(typed);
    await expect.element(next).toHaveFocus();
    await expect.element(button('Remove status')).toBeVisible();

    next.element().blur();
    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(before);

    next.element().focus();
    await userEvent.keyboard(REDO_KEYS[0].press);
    expect(opened.read()).toEqual(typed);
    await userEvent.keyboard(REDO_KEYS[0].press);
    await expect.element(button('Remove status')).not.toBeInTheDocument();
    expect(opened.read()).toEqual(typed);
  });

  test('take back what was typed in a text field there, and nothing in the page after that', async () => {
    const opened = openVisualEditor('---\nowner: Ana\n---\nMeeting notes\n');
    showProperties(opened);
    await typeAtEndInOneStep(opened, ' mine');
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
    await typeAtEndInOneStep(opened, ' mine');
    const typed = opened.read();
    expect(typed.shown).toContain(' mine');

    await button('Remove status').click();
    expect(document.activeElement).toBe(opened.surface);
    const source = opened.page.ydoc.getText('source');
    expect(source.toString()).toBe('Meeting notes\n');
    button('Add properties').nth(1).element().focus();
    await expect.element(button('Add properties').nth(1)).toHaveFocus();
    await userEvent.keyboard(UNDO);

    expect(opened.read()).toEqual(typed);
    expect(source.toString()).toBe('Meeting notes\n');
  });
});

function inDialog(...content: ReactElement[]): ReactElement {
  return createElement(
    Dialog,
    { open: true },
    createElement(DialogContent, null, createElement(DialogTitle, null, 'Rename page'), ...content),
  );
}

function inBoxBesideTheText(...content: ReactElement[]): ReactElement {
  const box = { className: 'w-80', 'data-ok-declines-keyboard': '' };
  return createElement(
    Popover,
    { open: true },
    createElement(PopoverTrigger, null, 'Selected text'),
    createElement(PopoverContent, box, ...content),
  );
}

describe('Undo pressed while something open in front of the page holds the keyboard', () => {
  test.each(EDITORS)(
    'leave the page in the $name editor alone when it is the type menu of a property',
    async ({ open }) => {
      const opened = open('---\nowner: Ana\n---\nMeeting notes\n');
      showProperties(opened);
      const before = opened.read();
      await typeAtEndInOneStep(opened, ' mine');
      const typed = opened.read();
      expect(typed.shown).toContain(' mine');

      await button('owner type: Text. Click to change.').click();
      await expect.element(screen.getByRole('menu')).toHaveFocus();
      await userEvent.keyboard(UNDO);
      expect(opened.read()).toEqual(typed);
      await expect.element(screen.getByRole('menu')).toHaveFocus();

      await userEvent.keyboard('{Escape}');
      await userEvent.click(opened.surface);
      await userEvent.keyboard(UNDO);
      expect(opened.read()).toEqual(before);
    },
  );

  test.each([
    { layer: 'a dialog', open: inDialog },
    { layer: 'a box beside the selected text', open: inBoxBesideTheText },
  ])(
    'take back what was typed in a text field of $layer, from its button too, and nothing in the page after that',
    async ({ open }) => {
      const opened = openVisualEditor();
      await typeAtEndInOneStep(opened, ' mine');
      const typed = opened.read();
      expect(typed.shown).toContain(' mine');
      renderWithPersonalSettings(
        open(
          createElement('input', { 'aria-label': 'Page name', defaultValue: 'Notes' }),
          createElement('button', { type: 'button' }, 'Rename'),
        ),
      );
      const field = screen.getByRole('textbox', { name: 'Page name', exact: true });
      await field.click();
      await userEvent.keyboard('{End}!');
      await expect.element(field).toHaveValue('Notes!');

      await userEvent.keyboard(UNDO);
      await expect.element(field).toHaveValue('Notes');
      await userEvent.keyboard(UNDO);
      expect(opened.read()).toEqual(typed);

      await userEvent.keyboard('?');
      await expect.element(field).toHaveValue('Notes?');
      button('Rename').element().focus();
      await userEvent.keyboard(UNDO);
      await expect.element(field).toHaveValue('Notes');
      await userEvent.keyboard(UNDO);
      expect(opened.read()).toEqual(typed);
    },
  );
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
    caretBefore('Meets');
    await step('## ');

    await userEvent.keyboard(UNDO);
    expect(read().shown).toBe('## Meets and greeting notes');
    await userEvent.keyboard(UNDO);
    expect(read()).toEqual({
      shown: 'Meets and greeting notes',
      shared: 'Meets and greeting notes',
    });
    await userEvent.keyboard(UNDO);

    expect(read()).toEqual({ shown: 'Meeting notes', shared: 'Meeting notes' });
  });

  test('leaves the word that someone else typed right behind', async () => {
    const { page, read, click, caretBefore, step } = openWithSteps();
    await click();
    await step('{End} tomorrow');
    applyRemoteChange(page.ydoc, (remote) =>
      appendToParagraph(remote.getXmlFragment('default'), 0, ' at noon'),
    );
    caretBefore('Meeting');
    await step('## ');
    await userEvent.keyboard(UNDO);
    expect(read().shown).toBe('## Meeting notes tomorrow at noon');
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
    caretBefore('Tickets');
    await step('## ');

    await userEvent.keyboard(UNDO);
    expect(read().shown).toBe('Meeting notes\n## Tickets until no');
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
    await typeAtEndInOneStep(opened, '\nTyped before the switch');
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

    await typeAtEndInOneStep(opened, 'mine');
    expect(opened.read().shared).toContain('mine');
    await userEvent.keyboard(UNDO);
    expect(opened.read()).toEqual(returned);
  });

  test('Undo still takes back earlier typing after a look at an unchanged page', async () => {
    const opened = openMarkdownEditor();
    const before = opened.read();
    await typeAtEndInOneStep(opened, 'mine');
    opened.showVisualEditor(true);
    opened.showVisualEditor(false);

    await userEvent.click(opened.surface);
    await userEvent.keyboard(UNDO);

    expect(opened.read()).toEqual(before);
  });
});
