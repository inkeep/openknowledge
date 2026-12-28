import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { Editor } from '@tiptap/core';
import Collaboration from '@tiptap/extension-collaboration';
import { expect, onTestFinished, test } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { readUndoManager, textPosition } from '../editor-rig.test-helper';
import { sharedExtensions } from './shared';

const markdown = new MarkdownManager({ extensions: sharedExtensions });

const PAGE = '# Plan\n\nIntro.\n\n## Costs\n\nThe hall is paid.\n\n## Dates\n\nMay 4.\n';

function openPage() {
  const shared = new Y.Doc();
  const host = document.body.appendChild(document.createElement('div'));
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, Collaboration.configure({ document: shared })],
  });
  onTestFinished(() => {
    editor.destroy();
    host.remove();
    shared.destroy();
  });
  editor.commands.setContent(markdown.parse(PAGE));
  readUndoManager(editor)?.clear();
  editor.view.focus();

  const select = (first: string, last: string) => {
    const to = textPosition(editor, last) + last.length;
    editor.commands.setTextSelection({ from: textPosition(editor, first), to });
  };
  return { editor, select, saved: () => markdown.serialize(editor.getJSON()) };
}

test.each([
  ['cut', '{ControlOrMeta>}x{/ControlOrMeta}'],
  ['deleted', '{Backspace}'],
])(
  'a section %s from its heading to its last letter leaves an empty line, and one Undo brings it back',
  async (_how, keys) => {
    const { editor, select, saved } = openPage();
    select('Costs', 'is paid.');

    await userEvent.keyboard(keys);
    expect(saved()).toBe('# Plan\n\nIntro.\n\n\n## Dates\n\nMay 4.\n');

    editor.commands.undo();
    expect(saved()).toBe(PAGE);
  },
);

test.each([
  ['the words of a heading', 'Costs', '{Backspace}Budget', '## Budget\n\nThe hall is paid.'],
  ['a whole section', 'is paid.', 'Budget', '## Budget'],
])('typing in place of %s makes a heading', async (_what, last, keys, section) => {
  const { select, saved } = openPage();
  select('Costs', last);

  await userEvent.keyboard(keys);

  expect(saved()).toBe(`# Plan\n\nIntro.\n\n${section}\n\n## Dates\n\nMay 4.\n`);
});

test('a title composed over a section is a heading, and the next section still goes whole', async () => {
  const { select, saved } = openPage();
  select('Costs', 'is paid.');

  await cdp().send('Input.imeSetComposition', { text: 'に', selectionStart: 1, selectionEnd: 1 });
  await cdp().send('Input.insertText', { text: '日本' });
  await expect.poll(saved).toBe('# Plan\n\nIntro.\n\n## 日本\n\n## Dates\n\nMay 4.\n');

  select('Dates', 'May 4.');
  await userEvent.keyboard('{Backspace}');
  expect(saved()).toBe('# Plan\n\nIntro.\n\n## 日本\n\n');
});
