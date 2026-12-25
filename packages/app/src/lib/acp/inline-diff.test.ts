import { expect, test } from 'vitest';
import { computeDiffRows } from './inline-diff';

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
