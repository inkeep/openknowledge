import type { Editor } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { page as screen, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { markdown, mountClipboardEditor } from '../clipboard/clipboard-editor.test-helper';
import {
  joinQuickChangesIntoOneUndoStep,
  readUndoManager,
  textPosition,
} from '../editor-rig.test-helper';

const PLACES: readonly (readonly [string, string, (line: string) => string])[] = [
  ['an ordinary line', 'near far', (line) => line],
  ['a list item', '- near far', (line) => `- ${line.replaceAll('\n', '\n  ')}`],
  ['a to-do', '- [ ] near far', (line) => `- [ ] ${line.replaceAll('\n', '\n  ')}`],
  ['a quote', '> near far', (line) => `> ${line.replaceAll('\n', '\n> ')}`],
  [
    'a callout',
    '<Callout>\n  near far\n</Callout>',
    (line) => `<Callout>\n  ${line.replaceAll('\n', '\n  ')}\n</Callout>`,
  ],
];
const SPOTS = [
  ['its middle', 'Bo', 'end'],
  ['its front', 'ask', 'front'],
  ['its end', 'first', 'end'],
] as const;

const saved = (editor: Editor) => markdown.serialize(editor.getJSON()).trimEnd();
const press = (keys: string) => userEvent.keyboard(keys);

function putCaret(editor: Editor, words: string, side: 'front' | 'end' = 'end'): void {
  const at = textPosition(editor, words);
  editor.commands.setTextSelection(side === 'end' ? at + words.length : at);
}

async function typedIn(source: string, note = ' %%ask Bo first%%', behind = 'near') {
  const editor = await mountClipboardEditor(source, null, { shared: new Y.Doc() });
  readUndoManager(editor)?.clear();
  joinQuickChangesIntoOneUndoStep(editor);
  editor.view.focus();
  putCaret(editor, behind);
  await press(note);
  readUndoManager(editor)?.stopCapturing();
  return editor;
}

describe.each(PLACES)('Enter in a note just typed in %s', (_place, source, page) => {
  test.each([
    [...SPOTS[0], 'near %%ask Bo\\\nmint  first%% far'],
    [...SPOTS[1], 'near %%\\\nmint ask Bo first%% far'],
    [...SPOTS[2], 'near %%ask Bo first\\\nmint %% far'],
  ] as const)('at %s begins a new line in it', async (_where, word, side, line) => {
    const editor = await typedIn(source);
    putCaret(editor, word, side);

    await press('{Enter}mint ');

    expect(saved(editor)).toBe(page(line));
  });

  test.each(SPOTS)('at %s is taken back by Backspace', async (_where, word, side) => {
    const editor = await typedIn(source);
    putCaret(editor, word, side);
    const { doc, selection } = editor.state;

    await press('{Enter}{Backspace}');

    expect(editor.getJSON()).toEqual(doc.toJSON());
    expect(editor.state.selection.toJSON()).toEqual(selection.toJSON());
  });
});

test('Enter pressed twice in a note just typed leaves an empty line in it', async () => {
  const editor = await typedIn('near far');
  putCaret(editor, 'Bo');

  await press('{Enter}{Enter}mint');

  expect(saved(editor)).toBe('near %%ask Bo\\\n\\\nmint first%% far');
});

test('Undo right after Enter in a note just typed leaves the words in front of it, and Redo brings the line back', async () => {
  const editor = await typedIn('near far');
  putCaret(editor, 'Bo');
  await press(' now');
  const typed = editor.getJSON();
  await press('{Enter}mint');
  const lines = editor.getJSON();

  editor.commands.undo();
  expect(editor.getJSON()).toEqual(typed);
  editor.commands.redo();
  expect(editor.getJSON()).toEqual(lines);
});

test.each([
  ['first', 'Ana', 'near %%call Ana\\\nmint%% and %%ask Bo first%% far'],
  ['second', 'Bo', 'near %%call Ana%% and %%ask Bo\\\nmint first%% far'],
])(
  'Enter in the %s of two notes just typed in a line begins a new line in that one',
  async (_nth, word, line) => {
    const editor = await typedIn('near far', ' %%call Ana%% and %%ask Bo first%%');
    putCaret(editor, word);

    await press('{Enter}mint');

    expect(saved(editor)).toBe(line);
  },
);

describe('Enter begins a new paragraph', () => {
  test.each([
    ['in front of a note just typed', 'near ', 'near \n\nmint%%ask Bo first%% far'],
    ['behind a note just typed', 'first%%', 'near %%ask Bo first%%\n\nmint far'],
  ])('%s', async (_where, words, text) => {
    const editor = await typedIn('near far');
    putCaret(editor, words);

    await press('{Enter}mint');

    expect(editor.getText()).toBe(text);
  });

  test.each([
    [
      'in a note that is first in its line',
      '%%ask Bo first%% at nine',
      '%%ask Bo',
      'mint first%% at nine',
    ],
    ['in an HTML note', 'so <!-- ask Bo first --> far', 'so <!-- ask Bo', 'mint first --> far'],
    ['in code', 'so `%%ask Bo first%%` far', 'so %%ask Bo', 'mint first%% far'],
    ['between two notes', 'so %%ask%% Bo %%first%% far', 'so %%ask%% Bo', 'mint %%first%% far'],
  ])('%s', async (_where, line, first, second) => {
    const editor = await typedIn('near', `{Enter}${line}`);
    putCaret(editor, 'Bo');

    await press('{Enter}mint');

    expect(editor.getText()).toBe(`near\n\n${first}\n\n${second}`);
  });
});

test('Enter keeps a link to a page that is selected in a note just typed', async () => {
  const editor = await typedIn('near [[Plan]] far', '%%ask ', 'near ');
  putCaret(editor, ' far', 'front');
  await press(' first%%');
  let link = -1;
  editor.state.doc.descendants(({ type }, at) => {
    if (type.name === 'wikiLink') link = at;
  });
  editor.commands.setNodeSelection(link);

  await press('{Enter}');

  expect(saved(editor)).toContain('[[Plan]] first%% far');
});

test('Enter in a note just typed in a table cell leads to the cell below', async () => {
  const editor = await typedIn('| near | b |\n| - | - |\n| other | c |');
  putCaret(editor, 'Bo');

  await press('{Enter} mint');

  expect(saved(editor)).toBe('| near %%ask Bo first%% | b |\n| - | - |\n| other mint | c |');
});

test('Enter in the menu opened in a note just typed takes the chosen block', async () => {
  const editor = await typedIn('near far');
  putCaret(editor, 'Bo');

  await press(' /divider');
  await expect.element(screen.getByRole('option').first()).toBeVisible();
  await press('{Enter}');

  expect(saved(editor)).toContain('\n\n---\n\n');
});
