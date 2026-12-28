import { EditorSelection, EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { sharedExtensions } from '@inkeep/openknowledge-core';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { describe, expect, onTestFinished, test } from 'vitest';
import { headlessEditor } from './headless-editor.test-helper';
import {
  fixedEditingSurfaceFor,
  getSelectionStats,
  publishSelectionStats,
  selectionStatsFromSource,
  selectionStatsFromWysiwyg,
  subscribeSelectionStats,
} from './selection-stats';

const COUNT = { words: 2, chars: 11, tokens: 3 };

test('the count of a selection is kept per page and editor, tells listeners once per real change, and goes with the selection', () => {
  let calls = 0;
  onTestFinished(
    subscribeSelectionStats(() => {
      calls += 1;
    }),
  );
  publishSelectionStats('a', 'wysiwyg', null);
  expect(calls).toBe(0);
  expect(getSelectionStats(null, 'wysiwyg')).toBeNull();

  publishSelectionStats('a', 'wysiwyg', COUNT);
  publishSelectionStats('a', 'wysiwyg', { ...COUNT });
  expect(calls).toBe(1);
  expect(getSelectionStats('a', 'wysiwyg')).toBe(COUNT);

  publishSelectionStats('a', 'wysiwyg', { ...COUNT, words: 3 });
  publishSelectionStats('a', 'source', COUNT);
  publishSelectionStats('b', 'wysiwyg', COUNT);
  publishSelectionStats('a', 'wysiwyg', null);
  expect(calls).toBe(5);
  expect(getSelectionStats('a', 'wysiwyg')).toBeNull();
  expect(getSelectionStats('a', 'source')).toBe(COUNT);
  expect(getSelectionStats('b', 'wysiwyg')).toBe(COUNT);
});

test.each([
  { selected: 'hello world', from: 1, to: 12, count: { words: 2, chars: 11, tokens: 3 } },
  { selected: 'nothing', from: 3, to: 3, count: null },
  { selected: 'only a space', from: 6, to: 7, count: null },
])('in the visual editor, $selected counts as $count', ({ from, to, count }) => {
  const editor = headlessEditor({
    content: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello world' }] }],
    },
    extensions: sharedExtensions,
  });
  editor.commands.setTextSelection({ from, to });
  expect(selectionStatsFromWysiwyg(editor)).toEqual(count);
});

test('in the visual editor, linked pages and tags count with the words they show', () => {
  const editor = headlessEditor({
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(
      'The boat leaves [[Market Street]] after the [[bus-3|Hospital Bus]] arrives #tonight\n',
    ),
    extensions: sharedExtensions,
  });
  editor.commands.selectAll();
  expect(selectionStatsFromWysiwyg(editor)).toMatchObject({ words: 11 });
});

test('in the visual editor, marked cells count together', () => {
  const editor = headlessEditor({
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(
      '| Lead | Time |\n| --- | --- |\n| Ana Reed | 8 |\n| Benjamin | 9 |\n',
    ),
    extensions: sharedExtensions,
  });
  const cells: number[] = [];
  editor.state.doc.descendants(({ type, textContent }, position) => {
    if (type.spec.tableRole && ['Ana Reed', 'Benjamin'].includes(textContent)) cells.push(position);
  });
  editor.commands.setCellSelection({ anchorCell: cells[0], headCell: cells[1] });
  expect(selectionStatsFromWysiwyg(editor)).toMatchObject({ words: 3, chars: 17 });
});

test.each([
  { selected: 'a heading', ranges: [[0, 8]], count: { words: 1, chars: 5, tokens: 2 } },
  {
    selected: 'words at two cursors',
    ranges: [
      [3, 8],
      [9, 14],
    ],
    count: { words: 2, chars: 11, tokens: 3 },
  },
  { selected: 'nothing', ranges: [[3, 3]], count: null },
  { selected: 'only a line break', ranges: [[8, 9]], count: null },
])(
  'in the Markdown editor, $selected counts the text a reader sees: $count',
  ({ ranges, count }) => {
    const state = EditorState.create({
      doc: '## Hello\nworld',
      extensions: EditorState.allowMultipleSelections.of(true),
      selection: EditorSelection.create(
        ranges.map(([from, to]) => EditorSelection.range(from, to)),
      ),
    });
    expect(selectionStatsFromSource({ state } as EditorView)).toEqual(count);
  },
);

describe('fixedEditingSurfaceFor fixes the editing surface only for documents with one editor', () => {
  test.each([
    ['notes/example', null],
    ['notes/example.md', null],
    ['notes/example.ts', 'source'],
    ['notes/data.json', 'source'],
    ['diagram.mmd', null],
    [null, null],
  ] as const)('%s edits on a fixed %s surface', (documentPath, expected) => {
    expect(fixedEditingSurfaceFor(documentPath)).toBe(expected);
  });
});
