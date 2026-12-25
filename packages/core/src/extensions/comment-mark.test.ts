import { getSchema } from '@tiptap/core';
import { expect, test } from 'vitest';
import { sharedExtensions } from './shared.ts';

test('a comment written in a page is marked as one, for the stylesheet and for the clipboard', () => {
  const { marks, nodes } = getSchema(sharedExtensions);

  expect(marks.comment?.spec.toDOM?.(marks.comment.create(), true)).toEqual([
    'span',
    expect.objectContaining({ class: 'comment-mark', 'data-clipboard-omit': 'true' }),
    0,
  ]);
  expect(nodes.commentBlock?.spec.toDOM?.(nodes.commentBlock.create())).toEqual([
    'aside',
    expect.objectContaining({ class: 'comment-block', 'data-clipboard-omit': 'true' }),
    0,
  ]);
});
