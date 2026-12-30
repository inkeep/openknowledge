import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { Editor } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { textPosition } from '../editor-rig.test-helper';
import { TiptapFindReplace } from '../find-replace/tiptap-find-replace-extension';
import { headlessEditor } from '../headless-editor.test-helper';
import { HiddenNote } from './hidden-note';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

function pageWithCaretBefore(words: string, markdown: string): Editor {
  const editor = headlessEditor({
    content: mdManager.parse(markdown),
    extensions: [...sharedExtensions, TiptapFindReplace, HiddenNote],
  });
  editor.commands.setTextSelection(textPosition(editor, words));
  return editor;
}

const saved = (editor: Editor) => mdManager.serialize(editor.getJSON()).trimEnd();

test('what is typed between two notes of different kinds stays visible', () => {
  const editor = pageWithCaretBefore('two', '%%one%%<!-- two -->');

  editor.view.dispatch(editor.state.tr.insertText('new'));

  expect(saved(editor)).toBe('%%one%%new<!-- two -->');
});

test.each([
  [
    'the last word before a line break in a note stays hidden',
    'Ana',
    '%%ask Ana%%\\\n%%about it%%',
    '%%ask new%%\\\n%%about it%%',
  ],
  ['a note in front of another one stays visible', 'one', '%%one%%<!-- two -->', 'new<!-- two -->'],
])('what is typed over %s', (_what, words, page, typed) => {
  const editor = pageWithCaretBefore(words, page);
  const { from } = editor.state.selection;

  editor.view.dispatch(editor.state.tr.insertText('new', from, from + words.length));

  expect(saved(editor)).toBe(typed);
});

test('what is typed from one half of a note into a note inside the other half stays hidden', () => {
  const editor = pageWithCaretBefore('50%', '<!-- to 50% -->\\\n%%ask <!-- Ana --> about it%%');
  const { from } = editor.state.selection;

  editor.view.dispatch(
    editor.state.tr.insertText('new', from, textPosition(editor, 'Ana') + 'Ana'.length),
  );

  expect(saved(editor)).toBe('<!-- to -->%%new about it%%');
});

test.each([
  ['a separator', '---'],
  ['a picture', '![pic](./a.png)'],
  ['nothing but the end of a line', ''],
])('what is typed over %s between two notes stays visible', (_what, between) => {
  const editor = pageWithCaretBefore('two', `x %%one%%\n\n${between}\n\n%%two%% y`);
  const to = editor.state.selection.from;
  editor.commands.setTextSelection({ from: textPosition(editor, 'one') + 'one'.length, to });

  editor.view.dispatch(editor.state.tr.insertText('new'));

  expect(saved(editor)).toBe('x %%one%%new%%two%% y');
});

test('a page link put from the middle of one note into the next, over nothing visible, stays hidden', () => {
  const editor = pageWithCaretBefore('ne', 'x %%one%%\n\n%%\n\nblock\n\n%%\n\n%%two%% y');
  const { from } = editor.state.selection;
  const to = textPosition(editor, 'wo');

  editor.commands.insertContentAt({ from, to }, { type: 'wikiLink', attrs: { target: 'Plan' } });

  expect(saved(editor)).toBe('x %%o[[Plan]]wo%% y');
});

test('a page link picked for a typed query stays hidden in a note', () => {
  const editor = pageWithCaretBefore('about', 'Price. %%ask Ana about it%% end.');
  editor.view.dispatch(editor.state.tr.insertText('[[Pl'));
  const to = editor.state.selection.from;

  editor
    .chain()
    .deleteRange({ from: to - 4, to })
    .insertContent({ type: 'wikiLink', attrs: { target: 'Plan' } })
    .insertContent({ type: 'text', text: ' ' })
    .run();

  expect(saved(editor)).toBe('Price. %%ask Ana [[Plan]] about it%% end.');
});

describe.each([
  ['Replace', (editor: Editor) => editor.commands.replaceCurrentFindMatch('new')],
  ['Replace all', (editor: Editor) => editor.commands.replaceAllFindMatches('new')],
])('%s in Find and replace', (_button, replace) => {
  test.each([
    [
      'the last word of a note hidden',
      'it',
      '%%ask Ana about it%% end.',
      '%%ask Ana about new%% end.',
    ],
    ['words between two notes visible', 'Prices', '%%one%%Prices%%two%% y', '%%one%%new%%two%% y'],
  ])('keeps %s', (_what, query, page, replaced) => {
    const editor = pageWithCaretBefore(query, page);
    editor.commands.setFindQuery(query);

    replace(editor);

    expect(saved(editor)).toBe(replaced);
  });
});

test('Replace all keeps the end of every note hidden', () => {
  const editor = pageWithCaretBefore('Ana', '%%ask Ana%% and %%tell Ana%% end.');
  editor.commands.setFindQuery('Ana');

  editor.commands.replaceAllFindMatches('Bob');

  expect(saved(editor)).toBe('%%ask Bob%% and %%tell Bob%% end.');
});
