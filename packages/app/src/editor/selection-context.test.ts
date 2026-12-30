import { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import { afterEach, describe, expect, onTestFinished, test } from 'vitest';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import {
  getSelectionContext,
  INLINE_SELECTION_MAX_CHARS,
  lightRenderMarkdownPreview,
  publishSelectionContext,
  readCurrentSelectionContext,
  type SelectionSnapshot,
  selectionChipLabel,
  selectionSnapshotFromFrontmatter,
  selectionSnapshotFromSource,
  selectionSnapshotToCompose,
  subscribeSelectionContext,
} from './selection-context';

function snap(over: Partial<SelectionSnapshot> = {}): SelectionSnapshot {
  return {
    surface: 'wysiwyg',
    documentPath: 'd',
    markdown: 'x',
    charLen: 1,
    lineCount: 1,
    ...over,
  };
}

function sourceView(doc: string, anchor: number, head: number): EditorView {
  return { state: EditorState.create({ doc, selection: { anchor, head } }) } as EditorView;
}

afterEach(() => {
  for (const surface of ['wysiwyg', 'source', 'frontmatter'] as const) {
    publishSelectionContext('d', surface, null);
    publishSelectionContext('notes', surface, null);
  }
});

describe('the selection the chat box reads', () => {
  test('is kept per editor of a page, tells listeners once per real change, and goes when the selection does', () => {
    let calls = 0;
    onTestFinished(
      subscribeSelectionContext(() => {
        calls += 1;
      }),
    );
    publishSelectionContext('d', 'wysiwyg', null);
    expect(calls).toBe(0);

    const visual = snap({ markdown: 'visual' });
    publishSelectionContext('d', 'wysiwyg', visual);
    publishSelectionContext('d', 'wysiwyg', snap({ markdown: 'visual' }));
    expect(calls).toBe(1);
    expect(getSelectionContext('d', 'wysiwyg')).toBe(visual);

    const next = snap({ markdown: 'next' });
    publishSelectionContext('d', 'wysiwyg', next);
    expect(calls).toBe(2);
    expect(getSelectionContext('d', 'wysiwyg')).toBe(next);

    const source = snap({ surface: 'source', markdown: 'source' });
    publishSelectionContext('d', 'source', source);
    publishSelectionContext('d', 'wysiwyg', null);
    expect(calls).toBe(4);
    expect(getSelectionContext('d', 'wysiwyg')).toBeNull();
    expect(getSelectionContext('d', 'source')).toBe(source);
  });

  test("a brain switch forgets the last brain's selection and tells subscribers", () => {
    publishSelectionContext('notes', 'source', snap({ surface: 'source', markdown: 'old' }));
    expect(readCurrentSelectionContext('notes', 'source')?.markdown).toBe('old');
    let calls = 0;
    const unsub = subscribeSelectionContext(() => {
      calls += 1;
    });
    try {
      switchBrainScope(getBrainScope());

      expect(getSelectionContext('notes', 'source')).toBeNull();
      expect(readCurrentSelectionContext('notes', 'source')).toBeNull();
      expect(calls).toBe(1);
    } finally {
      unsub();
    }
  });
});

describe('selectionSnapshotFromSource', () => {
  const doc = 'line one\nline two\nline three';

  test('single-line selection → lineCount 1 and the line number on both ends', () => {
    const out = selectionSnapshotFromSource(sourceView(doc, 9, 17), 'notes');
    expect(out).toEqual({
      surface: 'source',
      documentPath: 'notes',
      markdown: 'line two',
      charLen: 8,
      lineCount: 1,
      sourceLineStart: 2,
      sourceLineEnd: 2,
    });
  });

  test('multi-line selection → line range spanning the selected lines', () => {
    const out = selectionSnapshotFromSource(sourceView(doc, 14, 22), 'notes');
    expect(out?.sourceLineStart).toBe(2);
    expect(out?.sourceLineEnd).toBe(3);
    expect(out?.lineCount).toBe(2);
  });

  test('collapsed selection → null', () => {
    expect(selectionSnapshotFromSource(sourceView(doc, 5, 5), 'notes')).toBeNull();
  });
});

const LONG = 'a'.repeat(INLINE_SELECTION_MAX_CHARS);
const PAGES = 'ten chars\n'.repeat(2_000);
const BOOK = 'a'.repeat(1_000_000);

describe('what a selection becomes in the chat box', () => {
  test.each<
    [string, Partial<SelectionSnapshot>, string, ReturnType<typeof selectionSnapshotToCompose>]
  >([
    [
      'a few words of the visual editor go in as they are',
      { markdown: '## short', charLen: 8 },
      'notes.md (selection)',
      { kind: 'inline', markdown: '## short' },
    ],
    [
      'one long line of Markdown goes in by its line number',
      {
        surface: 'source',
        markdown: LONG,
        charLen: LONG.length,
        sourceLineStart: 4,
        sourceLineEnd: 4,
      },
      'notes.md (4)',
      { kind: 'lines', startLine: 4, endLine: 4 },
    ],
    [
      'several lines of Markdown go in by their line numbers',
      {
        surface: 'source',
        markdown: 'a\nb\nc',
        charLen: 5,
        lineCount: 3,
        sourceLineStart: 10,
        sourceLineEnd: 12,
      },
      'notes.md (10-12)',
      { kind: 'lines', startLine: 10, endLine: 12 },
    ],
    [
      'several lines of the visual editor, which has no line numbers, go in whole',
      { markdown: 'a\nb\nc', charLen: 5, lineCount: 3 },
      'notes.md (3 lines)',
      { kind: 'inline', markdown: 'a\nb\nc' },
    ],
    [
      'some pages of the visual editor go in whole',
      { markdown: PAGES, charLen: PAGES.length, lineCount: 2_000 },
      'notes.md (2000 lines)',
      { kind: 'inline', markdown: PAGES },
    ],
    [
      'a passage as long as a book goes in by its first words',
      { markdown: BOOK, charLen: BOOK.length },
      'notes.md (selection)',
      { kind: 'anchor', markdown: BOOK },
    ],
  ])('%s', (_name, selection, label, composed) => {
    expect(selectionChipLabel(snap(selection), 'notes.md')).toBe(label);
    expect(selectionSnapshotToCompose(snap(selection))).toEqual(composed);
  });
});

test.each([
  ['### A\n#### B', 'A B'],
  ['## Heading\n- one\n* two\n+ three', 'Heading \u2022 one \u2022 two \u2022 three'],
  ['1. first\n2. second', '\u2022 first \u2022 second'],
  ['> quoted line\njust prose', 'quoted line just prose'],
  ['```ts\n# const x = 1;\n```\n# after', '# const x = 1; after'],
  ['````html\n```\n<p>hi</p>\n~~~\n````\n# after', '``` <p>hi</p> ~~~ after'],
  ['| a | b |\n| - | - |\n| 1 | 2 |', 'a b 1 2'],
  ['<Callout type="note">\nhi\n</Callout>', 'component hi component'],
])('the preview of %j reads "%s", with no Markdown signs in it', (markdown, preview) => {
  expect(lightRenderMarkdownPreview(markdown)).toBe(preview);
});

describe('selectionSnapshotFromFrontmatter', () => {
  test('builds a frontmatter-surface snapshot from highlighted text', () => {
    expect(selectionSnapshotFromFrontmatter('a description value', 'notes')).toMatchObject({
      surface: 'frontmatter',
      documentPath: 'notes',
      markdown: 'a description value',
      lineCount: 1,
    });
  });

  test('returns null for empty / whitespace-only text', () => {
    expect(selectionSnapshotFromFrontmatter('', 'notes')).toBeNull();
    expect(selectionSnapshotFromFrontmatter('   \n  ', 'notes')).toBeNull();
  });

  test('counts lines across a multi-line property selection', () => {
    expect(selectionSnapshotFromFrontmatter('a\nb\nc', 'notes')?.lineCount).toBe(3);
  });
});
