import { describe, expect, test } from 'vitest';
import { mergeCarriesEdits, mergeHoldsNewWords } from './merge-carries-edits.ts';

type Texts = [base: string, page: string, source: string, merged: string];

describe('a merge carried the page’s edits over', () => {
  test.each<[string, ...Texts]>([
    [
      'beside words typed at the same spot',
      'We ship',
      'We ship now',
      'We ship it',
      'We ship now it',
    ],
    [
      'beside a new paragraph that begins with the same word',
      'Here.\n',
      'Here.\n\nTyped next.\n',
      'Here.\n\nTyped in Markdown.\n',
      'Here.\n\nTyped next.\n\nTyped in Markdown.\n',
    ],
    [
      'where only the number of empty lines differs',
      'Here.\n',
      'Here.\n\nNew.\n',
      'Here.\n\n\nMore.\n',
      'Here.\n\nNew.\n\nMore.\n',
    ],
    [
      'beside other words of a sentence written without spaces',
      '爱丽丝：已经开始发货了',
      '爱丽丝：已经开始发货了今天',
      '爱丽丝：现在正在值班中',
      '爱丽丝：现在正在值班中今天',
    ],
    [
      'where another 200,000 words were deleted',
      `One${' x'.repeat(200_000)}`,
      'One',
      `One now${' x'.repeat(200_000)}`,
      'One now',
    ],
    [
      'beside 40,000 empty lines, every second of which gained a space',
      ` \n \n`.repeat(20_000),
      `  \n \n`.repeat(20_000),
      ` \n \n`.repeat(20_000).concat('More.\n'),
      `  \n \n`.repeat(20_000).concat('More.\n'),
    ],
  ])('%s', (_where, base, page, source, merged) => {
    expect(mergeCarriesEdits({ base, page, source, merged })).toBe(true);
  });
});

describe('a merge damaged what was changed on the page', () => {
  test.each<[string, ...Texts]>([
    ['a new word is glued to the next', 'We ship it', 'We send it', 'We it', 'We endit'],
    [
      'words that were deleted are still there',
      'Put it here',
      'Put here',
      'Put it in here',
      'Put it in here',
    ],
    ['bold ends inside the word', 'The door', 'The **door**', 'The door now', 'The **doo**r now'],
    ['a heading mark stands in the line', 'We ship', '## We ship', 'So We ship', 'So ## We ship'],
    [
      'a list item lost its indent',
      '- one\n- two',
      '- one\n  - two',
      '- one\n- two more',
      '- one\n- two more',
    ],
    [
      'the second half of a split line stands twice',
      'One two three',
      'One\n\ntwo three',
      'One two\n\nthree',
      'One\n\ntwo three\n\nthree',
    ],
    [
      'a new paragraph stands inside another',
      'One two\n\nLast',
      'One two\n\nNew\n\nLast',
      'One\n\ntwo\n\nLast',
      'One\n\nNew\n\ntwo\n\nLast',
    ],
    [
      'a new word is torn in a sentence written without spaces',
      '我们发货了',
      '我们今天发货了',
      '我们都发货了',
      '我们今都天发货了',
    ],
  ])('%s', (_what, base, page, source, merged) => {
    expect(mergeCarriesEdits({ base, page, source, merged })).toBe(false);
  });
});

test.each<[string, boolean, ...Texts]>([
  [
    'behind a space that the page lost',
    true,
    'Soon\n==two==',
    'Soonp\n==two==',
    'Soon \n<mark>two</mark>',
    'Soon p\n<mark>two</mark>',
  ],
  [
    'in the other one of two highlights',
    false,
    '==one== ==ore==',
    '==oxne== ==ore==',
    '<mark>one</mark> ==ore==',
    '<mark>one</mark> ==oxre==',
  ],
  [
    'only as a highlight in another one',
    false,
    'One ==two==',
    '==One two==',
    'One <mark>two</mark>',
    '==One <mark>two</mark>==',
  ],
])('what changed on the page stands in the text %s: %s', (_where, holds, ...texts) => {
  const [base, page, source, merged] = texts;
  expect(mergeHoldsNewWords({ base, page, source, merged })).toBe(holds);
});
