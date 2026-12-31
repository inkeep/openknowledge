import { TextSelection } from '@tiptap/pm/state';
import type { Editor } from '@tiptap/react';
import { expect, test } from 'vitest';
import { textPosition } from '../editor-rig.test-helper';
import {
  dispatchClipboardEvent,
  markdown,
  mountClipboardEditor,
} from './clipboard-editor.test-helper';

const LINES = '%%\nBuy fresh bread.\n\nAsk for a receipt.\n%%';
const LIST = '%%\n- Buy fresh bread\n- Miranda\n- Ask for a receipt\n%%';
const saved = (editor: Editor) => markdown.serialize(editor.getJSON());

function select(editor: Editor, from: string, to = from): void {
  const start = textPosition(editor, from);
  const end = textPosition(editor, to) + to.length;
  editor.view.dispatch(
    editor.state.tr.setSelection(TextSelection.create(editor.state.doc, start, end)),
  );
  editor.view.focus();
}

function take(editor: Editor, kind: 'copy' | 'cut', from: string, to = from): DataTransfer {
  select(editor, from, to);
  const clipboard = new DataTransfer();
  dispatchClipboardEvent(editor, kind, clipboard);
  return clipboard;
}

test.each([
  ['copy', 'a line', LINES, 'fresh'],
  ['cut', 'a line', LINES, 'fresh'],
  ['copy', 'a list item', LIST, 'fresh'],
  ['cut', 'a whole list item', LIST, 'Miranda'],
] as const)(
  'after a %s, a word out of %s in a note takes the place of a word in a sentence',
  async (kind, _where, note, word) => {
    const page = await mountClipboardEditor(`${note}\n\nBring stale rolls.`);

    const clipboard = take(page, kind, word);
    select(page, 'stale');
    dispatchClipboardEvent(page, 'paste', clipboard);

    expect(saved(page)).toContain(`\n\nBring ${word} rolls.\n`);
    expect(clipboard.getData('text/plain') + clipboard.getData('text/html')).toBe('');
  },
);

test('a word cut out of a note goes into a code block', async () => {
  const page = await mountClipboardEditor(`${LINES}\n\n\`\`\`\n./deploy.sh\n\`\`\``);

  const clipboard = take(page, 'cut', 'fresh');
  page.commands.setTextSelection(textPosition(page, './deploy.sh'));
  dispatchClipboardEvent(page, 'paste', clipboard);

  expect(saved(page)).toContain('```\nfresh./deploy.sh\n```');
});

test('lines of code cut out of a note stay a code block, on the page and in another note', async () => {
  const code = 'def total(items):\n    # add_all up\n    yield 2';
  const page = await mountClipboardEditor(
    `%%\nKept.\n\n\`\`\`python title="Not marked"\n${code} * 3\n\`\`\`\n%%\n\nEnd.\n\n%%\nAnother.\n%%`,
  );

  const clipboard = take(page, 'cut', 'def', 'yield 2');
  for (const words of ['End.', 'Another.']) {
    page.commands.setTextSelection(textPosition(page, words) + words.length);
    page.commands.splitBlock();
    dispatchClipboardEvent(page, 'paste', clipboard);
  }

  const block = `\`\`\`python\n${code}\n\`\`\``;
  const cut = '%%\nKept.\n\n```python title="Not marked"\n * 3\n```\n%%';
  expect(saved(page)).toBe(`${cut}\n\nEnd.\n\n${block}\n\n%%\nAnother.\n\n${block}\n%%\n`);
});

test('a line of code marked with its line end in a note goes into a sentence as words', async () => {
  const page = await mountClipboardEditor('%%\nKept.\n\n```\nnpm test\nls\n```\n%%\n\nRun it now.');

  const clipboard = take(page, 'copy', 'npm test\n');
  select(page, 'it');
  dispatchClipboardEvent(page, 'paste', clipboard);

  expect(saved(page)).toContain('\n\nRun npm test now.\n');
});

test.each([
  ['all of a note', 'Buy fresh bread.\n\nAsk Ana.', 'Buy', 'Ana.'],
  ['all of a note but its last sign', 'Buy fresh bread.\n\nAsk Ana.', 'Buy', 'Ana'],
  ['a word out of a callout in a note', '<Callout title="Ana">\n\nBuy bread.\n\n</Callout>', 'Buy'],
])('%s, copied, is still a note where it goes', async (_what, words, from, to = from) => {
  const page = await mountClipboardEditor(`%%\n${words}\n%%\n\nEnd.`);

  const clipboard = take(page, 'copy', from, to);
  page.commands.setTextSelection(textPosition(page, 'End.') + 'End.'.length);
  dispatchClipboardEvent(page, 'paste', clipboard);

  const shown = page.getJSON().content?.filter(({ type }) => type !== 'commentBlock');
  expect(markdown.serialize({ type: 'doc', content: shown })).toBe('End.\n');
  expect(clipboard.getData('text/plain') + clipboard.getData('text/html')).toBe('');
});

test('all words of a note with an empty line below them, copied, are still a note', async () => {
  const page = await mountClipboardEditor(`${LINES}\n\nEnd.`);
  page.commands.setTextSelection(textPosition(page, 'receipt.') + 'receipt.'.length);
  page.commands.splitBlock();

  const clipboard = take(page, 'copy', 'Buy', 'receipt.');
  page.commands.setTextSelection(textPosition(page, 'End.') + 'End.'.length);
  dispatchClipboardEvent(page, 'paste', clipboard);

  const shown = page.getJSON().content?.filter(({ type }) => type !== 'commentBlock');
  expect(markdown.serialize({ type: 'doc', content: shown })).toBe('End.\n');
});
