import { readHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { clickedHeadingNow, readPageLetters } from './clicked-heading';

const PLAN = ['April', 'May', 'June']
  .map((month) => `## ${month}\n\n### Actions\n\nCall ${month === 'April' ? 'Ann' : 'Bea'}.\n\n`)
  .join('');

function lineAfter(page: string, row: number, edit: (text: Y.Text) => void): string | undefined {
  const text = new Y.Doc().getText('source');
  text.insert(0, page);
  const letters = readPageLetters(text);
  const read = { source: page, ...readHeadings(page) };
  edit(text);
  const source = text.toString();
  const now = { source, ...readHeadings(source) };
  const found = clickedHeadingNow(text, { letters, read, row }, now);
  if (found === undefined) return undefined;
  const line = now.lines[found];
  return source
    .split('\n')
    .slice(0, line + 1)
    .filter((text) => text.startsWith('#'))
    .slice(-2)
    .join(' / ');
}

function replace(text: Y.Text, old: string, put: string, nth = 0) {
  const at = text
    .toString()
    .split(old)
    .slice(0, nth + 1)
    .join(old).length;
  text.delete(at, old.length);
  text.insert(at, put);
}

test.each([
  {
    edit: 'a heading of the same name above it got another one',
    row: 3,
    change: (text: Y.Text) => replace(text, 'Actions', 'Decisions'),
    line: '## May / ### Actions',
  },
  {
    edit: 'it got another name itself',
    row: 1,
    change: (text: Y.Text) => replace(text, 'Actions', 'Decisions'),
    line: '## April / ### Decisions',
  },
  {
    edit: 'its level changed, and another one of its name was taken out',
    row: 3,
    change: (text: Y.Text) => {
      replace(text, '### Actions\n', '');
      replace(text, '###', '####');
    },
    line: '## May / #### Actions',
  },
  {
    edit: 'sections with a heading of the same name were added above and below',
    row: 3,
    change: (text: Y.Text) => {
      text.insert(0, '## March\n\n### Actions\n\n');
      text.insert(text.length, '## July\n\n### Actions\n');
    },
    line: '## May / ### Actions',
  },
  {
    edit: 'the section above it, which began with the same words, was taken out',
    row: 3,
    change: (text: Y.Text) => text.delete(0, text.toString().indexOf('## May')),
    line: '## May / ### Actions',
  },
  {
    edit: 'its section was cut and put back at the end',
    row: 0,
    change: (text: Y.Text) => {
      const april = text.toString().slice(0, text.toString().indexOf('## May'));
      text.delete(0, april.length);
      text.insert(text.length, april);
    },
    line: '### Actions / ## April',
  },
  {
    edit: 'a line of text and the heading in capital letters were pasted over it',
    row: 2,
    change: (text: Y.Text) => replace(text, '## May', 'Background.\n\n## MAY'),
    line: '### Actions / ## MAY',
  },
])('an outline row finds its heading after $edit', ({ row, change, line }) => {
  expect(lineAfter(PLAN, row, change)).toBe(line);
});

test.each([
  {
    edit: 'the heading was taken out',
    row: 1,
    change: (text: Y.Text) => replace(text, '### Actions\n', ''),
  },
  {
    edit: 'the last section was taken out',
    row: 5,
    change: (text: Y.Text) => {
      const june = text.toString().indexOf('## June');
      text.delete(june, text.length - june);
    },
  },
  {
    edit: 'the heading became a line of text',
    row: 1,
    change: (text: Y.Text) => replace(text, '### ', ''),
  },
])('an outline row leads nowhere once $edit', ({ row, change }) => {
  expect(lineAfter(PLAN, row, change)).toBeUndefined();
});
