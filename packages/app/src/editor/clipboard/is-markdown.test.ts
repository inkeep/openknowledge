import { describe, expect, test } from 'vitest';
import { isMarkdown } from './is-markdown.ts';

test.each([
  '# heading',
  'Title\n=====',
  'Subtitle\n----',
  '- one\n- two',
  '1. one\n2. two',
  '> quoted text',
  '| a | b |\n| - | - |\n| 1 | 2 |',
  '```typescript\nconst x = 1;\n```',
  '~~~js\ncode\n~~~',
  'Some text\n$$\n\\frac{a}{b}\n$$',
  'see [the docs](https://example.com)',
  'use `npm install` to add deps',
  'this is **bold** text',
  'this is __bold__ text',
  'this is ~~struck~~ text',
  "Tom's *favorite* movie",
  'text _foo_ text',
  '*favorite*',
  '_foo_',
  '<Callout type="note">body</Callout>',
  '<Image/>',
  '<img src="x.png" />',
  'Some <u>foo</u> text',
  '\\*not emphasis\\*',
  '\\\\foo',
])('reads as Markdown: %j', (text) => {
  expect(isMarkdown(text)).toBe(true);
});

test.each([
  '',
  'hello world',
  'if (x > y) {',
  'compare x > y and a < b',
  'this has a stray ` backtick',
  'plain <u> opener only here',
  '<u>\nfoo\n</u>',
  '<p>',
  '----',
  'hello -- world',
  'snake*case*var',
  'snake_case_var',
  '~strike~',
  '\\n word',
])('reads as plain words: %j', (text) => {
  expect(isMarkdown(text)).toBe(false);
});

const PROSE = 'Plain prose without markdown shape.';
const lines = (count: number) => Array(count).fill(PROSE).join('\n');

describe('a long text needs more than a stray sign', () => {
  test.each([
    ['two signs in 30 lines are not enough', `> quoted\n${lines(28)}\n\`code\` reference`, false],
    ['three are', `> quoted\n${lines(27)}\n\`code\` reference\nand **bold** word`, true],
  ])('%s', (_what, text, markdown) => {
    expect(isMarkdown(text)).toBe(markdown);
  });
});

describe('a very long text is read at its start and end only', () => {
  const FILLER = lines(8_000);
  const SIGNS = '# Heading\n\n- bullet\n\n```\ncode\n```\n';

  test.each([
    ['signs at its start', SIGNS + FILLER, true],
    ['signs at its end', `${FILLER}\n${SIGNS}`, true],
    ['signs in its middle', `${FILLER}\n${SIGNS}${FILLER}`, false],
    [
      'a sign that only the cut would make',
      `${'a'.repeat(32 * 1024 - 1)}>${'b'.repeat(200 * 1024)} text${'a'.repeat(32 * 1024 - 5)}`,
      false,
    ],
  ])('%s', (_what, text, markdown) => {
    expect(isMarkdown(text)).toBe(markdown);
  });
});
