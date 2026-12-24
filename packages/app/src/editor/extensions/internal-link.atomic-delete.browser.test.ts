import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { textPosition } from '../editor-rig.test-helper';
import { scopeExtensionsToDocument, sharedExtensions } from './shared';

const PAGE = 'notes/source.md';

function openPage(source: string): Editor {
  const host = document.body.appendChild(document.createElement('div'));
  const extensions = scopeExtensionsToDocument(sharedExtensions, PAGE);
  const editor = new Editor({
    element: host,
    extensions,
    content: new MarkdownManager({ extensions }).parse(source, { sourcePath: PAGE }),
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
  });
  editor.view.focus();
  expect(editor.view.hasFocus()).toBe(true);
  return editor;
}

const TO_A_PAGE = 'Before [**Target** doc](../target.md) after';

test.each([
  [
    'Backspace right after a page link removes all of it',
    TO_A_PAGE,
    ' after',
    '{Backspace}',
    'Before  after',
  ],
  [
    'Delete right before a page link removes all of it',
    TO_A_PAGE,
    'Target',
    '{Delete}',
    'Before  after',
  ],
  [
    'Backspace right after a web link removes one letter',
    'Before [Target](https://example.com) after',
    ' after',
    '{Backspace}',
    'Before Targe after',
  ],
])('%s', async (_name, source, caretBefore, key, left) => {
  const editor = openPage(source);
  editor.commands.setTextSelection(textPosition(editor, caretBefore));

  await userEvent.keyboard(key);

  expect(editor.getText()).toBe(left);
});

test('a link says its target aloud with hidden direction marks spelled out', async () => {
  const target = 'drop\u202Efdp.exe';
  openPage(`[file](${target})`);

  await expect
    .element(page.getByRole('link', { name: 'Link: drop\\u202efdp.exe', exact: true }))
    .toHaveAttribute('href', target);
});
