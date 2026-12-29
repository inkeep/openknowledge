import { expect, test } from 'vitest';
import { computeDiffRows, gitPatchRows } from './inline-diff';

test('git patches preserve file headers and highlight only changed lines in hunks', () => {
  expect(
    gitPatchRows(
      '--- a/one\n+++ b/one\n@@ -1 +1 @@\n-old\n+new\n context\ndiff --git a/two b/two\n+++ b/two\n',
    ),
  ).toEqual([
    { type: 'ctx', text: '--- a/one' },
    { type: 'ctx', text: '+++ b/one' },
    { type: 'ctx', text: '@@ -1 +1 @@' },
    { type: 'del', text: 'old' },
    { type: 'add', text: 'new' },
    { type: 'ctx', text: 'context' },
    { type: 'ctx', text: 'diff --git a/two b/two' },
    { type: 'ctx', text: '+++ b/two' },
  ]);
});

const MARKS = { add: '+', del: '-', ctx: ' ' } as const;

function shown(oldText: string | null, newText: string): string[] {
  return computeDiffRows(oldText, newText).map((row) =>
    row.type === 'gap' ? `${row.count} unchanged` : `${MARKS[row.type]} ${row.text}`,
  );
}

test('a new file shows each of its lines as added, a blank last line included', () => {
  expect(shown(null, 'a\n\n')).toEqual(['+ a', '+ ']);
});

test('a change in a long file keeps three lines on each side and counts the rest', () => {
  const lines = Array.from({ length: 40 }, (_, index) => `line ${index}`);
  expect(shown(lines.join('\n'), lines.with(20, 'line twenty').join('\n'))).toEqual([
    '17 unchanged',
    '  line 17',
    '  line 18',
    '  line 19',
    '- line 20',
    '+ line twenty',
    '  line 21',
    '  line 22',
    '  line 23',
    '16 unchanged',
  ]);
});

test('a short unchanged run stays whole, with no gap', () => {
  expect(shown('a\nb\nc\nd\n', 'a\nb\nc\nX\n')).toEqual(['  a', '  b', '  c', '- d', '+ X']);
});
