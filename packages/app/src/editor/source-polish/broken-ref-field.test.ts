import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { EditorState, Text } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { GFM } from '@lezer/markdown';
import { expect, test, vi } from 'vitest';
import { brokenRefField } from './broken-ref-field';

function observePrefixReads(doc: Text, seen: Set<string>): void {
  if (doc.children) {
    for (const child of doc.children) observePrefixReads(child, seen);
    return;
  }
  if (!('text' in doc) || !Array.isArray(doc.text))
    throw new Error('Expected CodeMirror text leaf');
  for (const [index, line] of doc.text.entries()) {
    if (typeof line === 'string' && line.startsWith('u')) {
      Object.defineProperty(doc.text, index, {
        get() {
          seen.add(line);
          return line;
        },
      });
    }
  }
}

function brokenMarks(state: EditorState) {
  const marks: Array<[number, number]> = [];
  for (const set of state.facet(EditorView.decorations)) {
    if (typeof set === 'function') continue;
    for (const cursor = set.iter(); cursor.value; cursor.next()) {
      if (cursor.value.spec.class === 'cm-link-ref-broken') marks.push([cursor.from, cursor.to]);
    }
  }
  return marks;
}

test('appending a paragraph preserves reference marks without rereading a growing prefix', () => {
  function readsDuringAppend(prefixSize: number, mode: 'parser only' | 'with field') {
    const reference = '[keep][missing]';
    const prefix = Array.from({ length: prefixSize }, (_, i) => `u${i}`);
    const paragraphs = [
      ...Array<string>(40).fill('head'),
      ...prefix,
      ...Array<string>(40).fill('tail'),
    ];
    const doc = Text.of([reference, '', ...paragraphs.flatMap((line) => [line, '']), '', 'end']);
    const seen = new Set<string>();
    observePrefixReads(doc, seen);
    const extensions = mode === 'parser only' ? [markdown()] : [markdown(), brokenRefField];
    const state = EditorState.create({ doc, extensions });
    const expectedMark = mode === 'parser only' ? [] : [[0, reference.length]];
    expect(brokenMarks(state)).toEqual(expectedMark);
    expect(doc.toJSON()).toContain(reference);
    expect(seen.size).toBe(prefixSize);

    seen.clear();
    const appended = state.update({
      changes: { from: doc.length, insert: '\n\nnew paragraph' },
    }).state;
    expect(brokenMarks(appended)).toEqual(expectedMark);
    const reads = seen.size;

    const defined = appended.update({
      changes: { from: appended.doc.length, insert: '\n\n[missing]: https://example.invalid/link' },
    }).state;
    expect(brokenMarks(defined)).toEqual([]);
    return reads;
  }

  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const parserShort = readsDuringAppend(16, 'parser only');
    const parserLong = readsDuringAppend(256, 'parser only');
    expect(parserLong).toBeLessThanOrEqual(parserShort);

    const short = readsDuringAppend(16, 'with field');
    const long = readsDuringAppend(256, 'with field');
    expect(
      long,
      `Parser alone read ${parserShort} and ${parserLong} prefix lines`,
    ).toBeLessThanOrEqual(short);
  } finally {
    vi.useRealTimers();
  }
});

test.each([
  {
    page: 'a missing definition',
    text: '[click here][missing]\n\nText.',
    broken: ['[click here][missing]'],
  },
  { page: 'a definition', text: '[click here][intro]\n\n[intro]: https://example.com', broken: [] },
  {
    page: 'a definition in other letters',
    text: '[text][MyLabel]\n\n[mylabel]: /page',
    broken: [],
  },
  {
    page: 'some of its definitions',
    text: '[a][one] [two][] [c][three] [four][]\n\n[one]: /page\n[two]: /page',
    broken: ['[c][three]', '[four][]'],
  },
  { page: 'only a definition', text: '[label]: https://example.com', broken: [] },
  { page: 'an inline link', text: 'Text with an [inline](url) link.', broken: [] },
  {
    page: 'references in code',
    text: '```md\n[foo][missing]\n```\n\nUse `[label][missing]` for refs.\n\n[real][missing]',
    broken: ['[real][missing]'],
  },
  {
    page: 'a definition in code only',
    text: '```md\n[foo]: https://example.com\n```\n\n[link][foo]',
    broken: ['[link][foo]'],
  },
])('on a page with $page, $broken is marked broken', ({ text, broken }) => {
  const state = EditorState.create({
    doc: text,
    extensions: [markdown({ base: markdownLanguage, extensions: [GFM] }), brokenRefField],
  });

  expect(brokenMarks(state).map(([from, to]) => text.slice(from, to))).toEqual(broken);
});

test('editing code fences updates distant reference marks in the same transaction', () => {
  const outside = '[outside][target]';
  const inside = '[inside][missing]';
  const doc = [
    outside,
    '',
    '~~~md',
    '[TARGET]: /page',
    inside,
    '~~~',
    '',
    '`[code][missing]`',
  ].join('\n');
  const state = EditorState.create({ doc, extensions: [markdown(), brokenRefField] });
  expect(brokenMarks(state)).toEqual([[0, outside.length]]);

  const opening = doc.indexOf('~~~md');
  const closing = doc.lastIndexOf('~~~');
  const unfence = state.update({
    changes: [
      { from: opening, to: opening + '~~~md'.length },
      { from: closing, to: closing + '~~~'.length },
    ],
  });
  const insideStart = doc.indexOf(inside) - '~~~md'.length;
  expect(brokenMarks(unfence.state)).toEqual([[insideStart, insideStart + inside.length]]);

  const restored = unfence.state.update({ changes: unfence.changes.invert(state.doc) }).state;
  expect(brokenMarks(restored)).toEqual([[0, outside.length]]);
});

test('one transaction that joins, splits and renames lines updates every changed range', () => {
  const doc = ['intro', '[a][target]', '', 'middle [b][target]', '', '[target]: /page'].join('\n');
  const state = EditorState.create({ doc, extensions: [markdown(), brokenRefField] });
  expect(brokenMarks(state)).toEqual([]);

  const join = doc.indexOf('\n[a]');
  const split = doc.indexOf(' [b]');
  const label = doc.lastIndexOf('target');
  const edit = state.update({
    changes: [
      { from: join, to: join + 1, insert: ' ' },
      { from: split, to: split + 1, insert: '\n' },
      { from: label, to: label + 'target'.length, insert: 'other' },
    ],
  });
  const text = edit.state.doc.toString();
  const marked = ['[a][target]', '[b][target]'].map((ref) => [
    text.indexOf(ref),
    text.indexOf(ref) + ref.length,
  ]);
  expect(brokenMarks(edit.state)).toEqual(marked);

  const restored = edit.state.update({ changes: edit.changes.invert(state.doc) }).state;
  expect(brokenMarks(restored)).toEqual([]);
});
