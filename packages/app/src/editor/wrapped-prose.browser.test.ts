import {
  documentBodyLineEnding,
  MarkdownManager,
  spellLineEndings,
} from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { sharedExtensions } from './extensions/shared';

function mountProse(source: string) {
  for (const level of ['warn', 'error'] as const) {
    const output = vi.spyOn(console, level);
    onTestFinished(() => output.mockRestore());
    onTestFinished(() => expect(output.mock.calls).toEqual([]));
  }

  const markdown = new MarkdownManager({ extensions: sharedExtensions });
  const element = document.body.appendChild(document.createElement('div'));
  onTestFinished(() => element.remove());
  const editor = new Editor({
    element,
    extensions: sharedExtensions,
    content: markdown.parse(source),
  });
  onTestFinished(() => editor.destroy());
  return { editor, markdown };
}

function focusProse(editor: Editor) {
  editor.view.focus();
  expect(editor.view.hasFocus()).toBe(true);
}

function openProse(source: string) {
  const { editor, markdown } = mountProse(source);
  const read = () =>
    spellLineEndings(markdown.serialize(editor.getJSON()), documentBodyLineEnding(source));
  expect(read()).toBe(source);
  focusProse(editor);
  return { editor, read };
}

for (const [label, ending] of [
  ['LF', '\n'],
  ['CRLF', '\r\n'],
]) {
  test(`typing at the first wrap in ${label} prose preserves both paragraphs and key order`, async () => {
    const neighbor = `other${ending}paragraph${ending}`;
    const { editor, read } = openProse(`line one${ending}line two${ending}${ending}${neighbor}`);
    editor.commands.setTextSelection(1 + 'line one'.length);
    await userEvent.keyboard(' X');
    expect(read()).toBe(`line one X${ending}line two${ending}${ending}${neighbor}`);
  });
}

test('typing into a heading over two lines keeps it a heading over two lines', async () => {
  const { editor, read } = openProse('Notes of\nthe week\n---\n');
  editor.commands.setTextSelection(1 + 'Notes of'.length);
  await userEvent.keyboard(' X');
  expect(read()).toBe('Notes of X\nthe week\n---\n');
});

test('replacing a word between CRLF wraps keeps the word in order and both wraps soft', async () => {
  const { editor, read } = openProse(
    'wrapped line one\r\nwrapped line two\r\nwrapped line three\r\n',
  );
  const from = 1 + editor.state.doc.child(0).textContent.indexOf('two');
  editor.commands.setTextSelection({ from, to: from + 'two'.length });
  expect(editor.state.doc.textBetween(from, editor.state.selection.to)).toBe('two');
  await userEvent.keyboard('second');
  expect(read()).toBe('wrapped line one\r\nwrapped line second\r\nwrapped line three\r\n');
});

test('replacing a selection across a CRLF wrap removes only that wrap and keeps the other soft', async () => {
  const { editor, read } = openProse('line one\r\nline two\r\nline three\r\n');
  const from = 1 + editor.state.doc.child(0).textContent.indexOf('one');
  const to = 1 + editor.state.doc.child(0).textContent.indexOf(' two');
  editor.commands.setTextSelection({ from, to });
  expect(editor.state.doc.textBetween(from, to)).toBe('one\r\nline');
  await userEvent.keyboard('X');
  expect(read()).toBe('line X two\r\nline three\r\n');
});

test('editing beside a hard break preserves soft wraps and both authored hard breaks', async () => {
  const { editor, read } = openProse('line one\nline two\\\nline three  \nline four\nline five\n');
  editor.commands.setTextSelection(1 + 'line one\nline two'.length);
  await userEvent.keyboard(' X');
  expect(read()).toBe('line one\nline two X\\\nline three  \nline four\nline five\n');
});

test('Shift+Enter adds one hard break after an existing soft wrap', async () => {
  const { editor, read } = openProse('one two\nthreefour\n');
  editor.commands.setTextSelection(1 + 'one two\nthree'.length);
  await userEvent.keyboard('{Shift>}{Enter}{/Shift}');
  expect(read()).toBe('one two\nthree\\\nfour\n');
});

test('typing in bold between CRLF wraps keeps the emphasis and both soft breaks', async () => {
  const { editor, read } = openProse('line one\r\n**bold**\r\nline three\r\n');
  editor.commands.setTextSelection(1 + 'line one\r\nbold'.length);
  expect(editor.isActive('strong')).toBe(true);
  await userEvent.keyboard('XY');
  expect(read()).toBe('line one\r\n**boldXY**\r\nline three\r\n');
});

async function selectProse(editor: Editor, prefix: string, selected: string) {
  const start = 1 + prefix.length;
  editor.commands.setTextSelection(start);
  expect(editor.state.selection.from).toBe(start);
  await userEvent.keyboard(`{Shift>}${'{ArrowRight}'.repeat(selected.length)}{/Shift}`);
  await expect
    .poll(() => {
      const { doc, selection } = editor.state;
      return doc.textBetween(selection.from, selection.to, '', '⏎');
    })
    .toBe(selected);
  expect(editor.view.hasFocus()).toBe(true);
}

for (const [label, ending] of [
  ['LF', '\n'],
  ['CRLF', '\r\n'],
]) {
  for (const [style, marker] of [
    ['backslash', '\\'],
    ['two-space', '  '],
  ]) {
    for (const [range, left, selected, right] of [
      ['with surrounding text', 'line t', 'wo⏎line th', 'ree'],
      ['alone', 'line two', '⏎', 'line three'],
    ]) {
      test(`typing over a ${style} break ${range} keeps both ${label} wraps soft`, async () => {
        const { editor, read } = openProse(
          ['line one', `line two${marker}`, 'line three', 'line four', ''].join(ending),
        );
        const prefix = `line one${ending}${left}`;
        await selectProse(editor, prefix, selected);
        await userEvent.keyboard('X');

        const { doc, selection } = editor.state;
        const expected = `${prefix}X${right}${ending}line four`;
        expect.soft(doc.textBetween(0, doc.content.size, '', '⏎')).toBe(expected);
        expect.soft(read()).toBe(expected + ending);
        expect(selection.empty).toBe(true);
        expect(selection.from).toBe(1 + prefix.length + 1);
      });
    }
  }
}

test('typing across a break keeps a later two-space break and bold text', async () => {
  const { editor, read } = openProse(
    'line one\nline two\\\nline three\nline four  \n**line five**\n',
  );
  await selectProse(editor, 'line one\nline t', 'wo⏎line th');
  await userEvent.keyboard('X');
  expect(read()).toBe('line one\nline tXree\nline four  \n**line five**\n');
});

test('typing over a selected wiki link keeps both soft wraps', async () => {
  const { editor, read } = openProse('line one\nline two [[Topic]]\nline three\n');
  await selectProse(editor, 'line one\nline two ', '⏎');
  await userEvent.keyboard('X');
  expect(read()).toBe('line one\nline two X\nline three\n');
});

test('replacing only text before a two-space break keeps the break and soft wraps', async () => {
  const { editor, read } = openProse('line one\nline two  \nline three\nline four\n');
  await selectProse(editor, 'line one\nline t', 'wo');
  await userEvent.keyboard('X');
  expect(read()).toBe('line one\nline tX  \nline three\nline four\n');
});

test('Backspace deletes just the selected hard break between soft wraps', async () => {
  const { editor, read } = openProse('line one\nline two\\\nline three\nline four\n');
  await selectProse(editor, 'line one\nline two', '⏎');
  await userEvent.keyboard('{Backspace}');
  expect(read()).toBe('line one\nline twoline three\nline four\n');
});

function rawProse(editor: Editor) {
  const { doc } = editor.state;
  return doc.textBetween(0, doc.content.size, '', '⏎');
}

for (const [label, text, selected, by, key, expected] of [
  ['the repeated letter over a selected CRLF wrap', 'ab\r\nb\nc', 'b\r\nb', 'editor', 'b', 'ab\nc'],
  [
    'the repeated letter over a keyboard-selected CRLF wrap',
    'ab\r\nb\nc',
    'b\r\nb',
    'keyboard',
    'b',
    'ab\nc',
  ],
  ['the repeated letter over a selected LF wrap', 'ab\nb\r\nc', 'b\nb', 'editor', 'b', 'ab\r\nc'],
  ['a new letter over a selected CRLF wrap', 'ab\r\nb\nc', 'b\r\nb', 'editor', 'x', 'ax\nc'],
  [
    'a new letter over a keyboard-selected CRLF wrap',
    'ab\r\nb\nc',
    'b\r\nb',
    'keyboard',
    'x',
    'ax\nc',
  ],
  ['a new letter over a selected LF wrap', 'ab\nb\r\nc', 'b\nb', 'editor', 'x', 'ax\r\nc'],
  [
    'the repeated letter over a selected wrap in LF-only prose',
    'ab\nb\nc',
    'b\nb',
    'editor',
    'b',
    'ab\nc',
  ],
  [
    'the repeated letter over a selected wrap in CRLF-only prose',
    'ab\r\nb\r\nc',
    'b\r\nb',
    'editor',
    'b',
    'ab\r\nc',
  ],
]) {
  test(`typing ${label} keeps the untouched wrap's line ending`, async () => {
    const { editor } = mountProse(`${text}\n`);
    expect(rawProse(editor)).toBe(text);
    focusProse(editor);

    const from = 1 + 'a'.length;
    if (by === 'keyboard') {
      editor.commands.setTextSelection(from);
      expect(editor.state.selection.from).toBe(from);
      const steps = selected.replaceAll('\r\n', '\n').length;
      await userEvent.keyboard(`{Shift>}${'{ArrowRight}'.repeat(steps)}{/Shift}`);
    } else {
      editor.commands.setTextSelection({ from, to: from + selected.length });
    }
    await expect
      .poll(() => {
        const { doc, selection } = editor.state;
        return [selection.from, doc.textBetween(selection.from, selection.to)];
      })
      .toEqual([from, selected]);
    expect(editor.view.hasFocus()).toBe(true);

    await userEvent.keyboard(key);

    const { selection } = editor.state;
    expect.soft(rawProse(editor)).toBe(expected);
    expect(selection.empty).toBe(true);
    expect(selection.from).toBe(from + key.length);
  });
}
