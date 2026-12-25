import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { textPosition } from './editor-rig.test-helper';
import { sharedExtensions } from './extensions/shared';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

function openPage(source: string): Editor {
  const host = document.body.appendChild(document.createElement('div'));
  const editor = new Editor({
    element: host,
    extensions: sharedExtensions,
    content: markdown.parse(source),
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  editor.view.focus();
  expect(editor.view.hasFocus()).toBe(true);
  return editor;
}

test.each<{ name: string; page: string; caretBefore?: string; keys: string; becomes: string }>([
  {
    name: 'a list typed with Enter, Tab and Shift+Tab',
    page: '',
    keys: '1. one{Enter}two{Tab}{Enter}three{Shift>}{Tab}{/Shift}',
    becomes: '1. one\n   1. two\n2. three\n',
  },
  {
    name: 'Backspace and Delete at the ends of an item',
    page: '- top\n  - child\n- next\n- last',
    caretBefore: 'next',
    keys: '{Backspace}{End}{Delete}',
    becomes: '- top\n  - childnextlast\n',
  },
  {
    name: 'Tab below a list leaves the paragraph and the caret where they were',
    page: '- one\n- two\n\nafter',
    caretBefore: 'after',
    keys: '{Tab}X',
    becomes: '- one\n- two\n\nXafter\n',
  },
  {
    name: 'Shift+Tab does the same',
    page: '- one\n- two\n\nafter',
    caretBefore: 'after',
    keys: '{Shift>}{Tab}{/Shift}X',
    becomes: '- one\n- two\n\nXafter\n',
  },
  {
    name: 'Tab in a table goes to the next cell',
    page: '| a | b |\n| - | - |\n| 1 | 2 |',
    caretBefore: '1',
    keys: '{Tab}{End}X',
    becomes: '| a | b |\n| - | - |\n| 1 | 2X |\n',
  },
])('$name', async ({ page, caretBefore, keys, becomes }) => {
  const editor = openPage(page);
  if (caretBefore) editor.commands.setTextSelection(textPosition(editor, caretBefore));

  await userEvent.keyboard(keys);

  expect(markdown.serialize(editor.getJSON())).toBe(becomes);
});
