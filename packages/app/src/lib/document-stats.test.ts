import { describe, expect, test } from 'vitest';
import {
  computeBodyStats,
  computePlainTextStats,
  computeSelectionStats,
  EMPTY_STATS,
} from './document-stats';

describe('computeBodyStats', () => {
  test.each([
    ['nothing', '', 0, 0],
    ['only white space', '   \n\n  \t  ', 0, 0],
    ['only frontmatter', '---\ntitle: Test\ntags: [a, b]\n---\n', 0, 0],
    ['frontmatter above text', '---\ntitle: Test\n---\nhello world', 2, 'hello world'.length],
    ['lines of text', 'one\ntwo\nthree', 3, 'one\ntwo\nthree'.length],
    [
      'lines ended with Shift+Enter',
      'Dear Kit,\\\nBring  \nthe book.',
      5,
      'Dear Kit,\nBring\nthe book.'.length,
    ],
    ['dashes beside a word', '--- separator ---', 1, '--- separator ---'.length],
    ['a link', 'see [the docs](https://example.com/page)', 3, 'see the docs'.length],
    ['an image', '![a long alt description](https://example.com/img.png)', 0, 0],
    ['a wiki link with an alias', 'see [[Some Page|the page]]', 3, 'see the page'.length],
    ['a wiki link without an alias', 'see [[Some Page]]', 3, 'see Some Page'.length],
    ['bold and inline code', '**use** `useEffect` here', 3, 'use useEffect here'.length],
    [
      'a code block between paragraphs',
      'before\n\n```js\nconst x = 1\n```\n\nafter',
      5,
      'before\nconst x = 1\nafter'.length,
    ],
    ['an empty component', 'hi\n\n<Callout type="info">\n\n</Callout>\n', 1, 'hi'.length],
    [
      'components with bodies',
      '<Card title="Ignored">\n\ncard body\n\n</Card>\n\n<Note>\n\nnote\n\n</Note>',
      3,
      'card body\nnote'.length,
    ],
    [
      'an inline component',
      'press <Kbd shortcut="cmd+s">save</Kbd> now',
      3,
      'press save now'.length,
    ],
  ])('counts what a reader sees of %s', (_label, markdown, words, chars) => {
    expect(computeBodyStats(markdown)).toMatchObject({ words, chars });
  });

  test('estimates a token for every four characters, rounded up, and none for no text', () => {
    expect(computeBodyStats('hello world foo').tokens).toBe(4);
    for (const empty of ['', '  \n', '---\ntitle: Test\n---\n'])
      expect(computeBodyStats(empty).tokens).toBe(0);
  });

  test('counts words in a script written without spaces', () => {
    expect(computeBodyStats('这是一个测试文档').words).toBeGreaterThan(1);
  });
});

test('counts frontmatter and Markdown syntax of a plain text file as literal source', () => {
  const source = '---\n{"a":1}\n---\n**bold**\n';
  expect(computePlainTextStats(source).chars).toBe(source.length);
});

describe('computeSelectionStats', () => {
  test.each([true, false])('a blank selection counts nothing (Markdown: %s)', (isMarkdown) => {
    expect(computeSelectionStats('   \n ', { isMarkdown })).toEqual(EMPTY_STATS);
  });

  test('counts Markdown syntax only where the editor shows it', () => {
    expect(computeSelectionStats(' ## Hello ', { isMarkdown: false })).toEqual({
      words: 1,
      chars: 8,
      tokens: 2,
    });
    expect(computeSelectionStats('## Hello', { isMarkdown: true })).toEqual({
      words: 1,
      chars: 5,
      tokens: 2,
    });
  });
});
