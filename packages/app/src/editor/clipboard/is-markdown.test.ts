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

const numbered = (count: number, line: (n: number) => string) =>
  Array.from({ length: count }, (_, i) => line(i + 1)).join('\n');

test.each([
  ['ten points', numbered(10, (n) => `- point ${n}`)],
  ['forty numbers', numbered(40, (n) => `${n}. step`)],
  ['ten to-dos', numbered(10, (n) => `- [ ] task ${n}`)],
  [
    'a table of eight rows',
    `| Crop | Month |\n| --- | --- |\n${numbered(8, (n) => `| Bean ${n} | ${n} |`)}`,
  ],
  [
    'minutes with titles',
    `# Garden\n\nWho came: Ana, Bo.\n\n## Beds\n\n${numbered(12, (n) => `Bed ${n} is dry.`)}`,
  ],
  ['a title and twelve sentences', `# Garden\n\n${numbered(12, () => 'We watered the beds.')}`],
  [
    'a list with a path that holds a star',
    numbered(12, (n) => (n === 5 ? '- look into src/*.ts for the rest' : `- point ${n}`)),
  ],
  [
    'a letter with three points',
    `${numbered(9, () => 'We walked along the river until it got dark.')}\n\n- the bridge\n- the mill\n- the ferry`,
  ],
  [
    'an answer with bold words and code in its sentences',
    numbered(16, (n) =>
      n % 2 ? `**Step ${n}** opens the gate with \`open\` and waits for it.` : '',
    ),
  ],
  [
    'a Japanese text with a link',
    `${numbered(11, () => '今日は庭で豆とトマトを植えました。')}\n[地図](map.md)を見てください。今日は庭です。`,
  ],
])('Markdown of ten lines and more, also with Windows line ends: %s', (_what, text) => {
  expect(isMarkdown(text)).toBe(true);
  expect(isMarkdown(text.replaceAll('\n', '\r\n'))).toBe(true);
});

test.each([
  [
    'a program with a template string',
    numbered(14, (n) => `const bed${n} = await water(\`bed-${n}\`, { litres: ${n} });`),
  ],
  [
    'a program with comments',
    numbered(14, (n) => (n % 3 ? `    total += beds[${n}]` : `# Add bed ${n} to the total`)),
  ],
  [
    'a settings file with a list',
    `# When to water\nbeds:\n${numbered(6, (n) => `  - name: bed ${n}\n    litres: ${n}`)}`,
  ],
  ['a log', numbered(12, (n) => `2026-04-0${n % 10} 07:00:00 INFO bed=${n} watered in 12ms`)],
  [
    'changed lines',
    numbered(12, (n) => (n % 2 ? `- water the beds at ${n}` : `+ water the beds at ${n + 1}`)),
  ],
  ['lines below a code comment', `/* Beds */\n${numbered(12, (n) => `- bed ${n}`)}`],
])('code and data of ten lines and more, also with Windows line ends: %s', (_what, text) => {
  expect(isMarkdown(text)).toBe(false);
  expect(isMarkdown(text.replaceAll('\n', '\r\n'))).toBe(false);
});

const CODE = 'const litres = beds.length * perBed;';
const code = (count: number) => numbered(count, () => CODE);

describe('a long piece of code needs more than a stray sign', () => {
  test.each([
    ['two signs in 30 lines are not enough', `> quoted\n${code(28)}\n\`code\` reference`, false],
    ['three are', `> quoted\n${code(27)}\n\`code\` reference\nand **bold** word`, true],
  ])('%s', (_what, text, markdown) => {
    expect(isMarkdown(text)).toBe(markdown);
  });
});

test('a text of nothing but blank lines is judged at once', { timeout: 5_000 }, () => {
  expect(isMarkdown(' \n'.repeat(120_000))).toBe(false);
});

describe('a very long text is read at its start and end only', () => {
  const FILLER = numbered(8_000, () => 'Plain prose without markdown shape.');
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
