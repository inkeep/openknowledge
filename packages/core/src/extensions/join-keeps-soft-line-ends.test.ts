import { getSchema } from '@tiptap/core';
import { joinBackward } from '@tiptap/pm/commands';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { describe, expect, test } from 'vitest';
import { MarkdownManager } from '../markdown/index.ts';
import { sharedExtensions } from './shared.ts';

const schema = getSchema(sharedExtensions);
const markdown = new MarkdownManager({ extensions: sharedExtensions });

function afterBackspaceBefore(word: string, source: string): string {
  const doc = schema.nodeFromJSON(markdown.parse(source));
  let start = 0;
  doc.descendants((node, pos) => {
    if (node.isText && node.text?.startsWith(word)) start = pos;
  });
  let state = EditorState.create({ schema, doc });
  state = state.apply(state.tr.setSelection(TextSelection.create(state.doc, start)));
  joinBackward(state, (tr) => {
    state = state.apply(tr);
  });
  return markdown.serialize(state.doc.toJSON());
}

describe('joining paragraphs', () => {
  test('keeps the line ends of text wrapped by hand', () => {
    expect(afterBackspaceBefore('Tickets', 'Open\nevery day.\n\nTickets are\nfree.\n')).toBe(
      'Open\nevery day.Tickets are\nfree.\n',
    );
  });

  test('keeps the breaks that a person made', () => {
    expect(afterBackspaceBefore('Tickets', 'Open\\\nevery day.\n\nTickets are  \nfree.\n')).toBe(
      'Open\\\nevery day.Tickets are  \nfree.\n',
    );
  });

  test.each([
    ['LF', '\n'],
    ['CRLF', '\r\n'],
  ])('breaks the lines of code that becomes text, and no others: %s', (_name, lineEnd) => {
    const page = 'Open\nevery day.\n\n```\nlet a\nlet b\n```\n';
    expect(afterBackspaceBefore('let a', page.replaceAll('\n', lineEnd))).toBe(
      `Open${lineEnd}every day.let a\\\nlet b\n`,
    );
  });
});
