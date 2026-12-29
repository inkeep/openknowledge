import { Text } from '@codemirror/state';
import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { extractHeadings, readHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { getSchema } from '@tiptap/core';
import { expect, test } from 'vitest';
import { headingAnchorTargets } from './extensions/heading-anchors';
import { publishedHeadingLines, sourceHeadingLines } from './source-heading-lines';
import { getSharedMarkdownManager } from './utils/md-singleton';

interface Page {
  readonly name: string;
  readonly lines: readonly string[];
  readonly headings: readonly (readonly [line: number, slug: string])[];
}

const PAGES: readonly Page[] = [
  {
    name: 'every heading level',
    lines: ['# Title', '', 'Intro.', '', '## A', '### B', '#### C', '##### D', '###### E', 'End.'],
    headings: [
      [1, 'title'],
      [5, 'a'],
      [6, 'b'],
      [7, 'c'],
      [8, 'd'],
      [9, 'e'],
    ],
  },
  {
    name: 'the same heading more than once, in any script',
    lines: ['# Notes', '', '## Notes', '', '## 東京', '', '## 東京', '', '## notes'],
    headings: [
      [1, 'notes'],
      [3, 'notes-1'],
      [5, '東京'],
      [7, '東京-1'],
      [9, 'notes-2'],
    ],
  },
  {
    name: 'hashes that make no heading',
    lines: ['# Real', '### ', '###   ', '## ---', '#NoSpace', '####### Seven', '## After'],
    headings: [
      [1, 'real'],
      [7, 'after'],
    ],
  },
  {
    name: 'an indented hash line',
    lines: ['# Real', '', '  ## Indented', '', '## After'],
    headings: [
      [1, 'real'],
      [3, 'indented'],
      [5, 'after'],
    ],
  },
  {
    name: 'a comment in the properties',
    lines: ['---', 'title: Doc', '# comment', '---', '', '# Real'],
    headings: [[6, 'real']],
  },
  {
    name: 'a blank after the opening fence of the properties',
    lines: ['--- ', 'title: Doc', '# comment', '---', '', '# Real'],
    headings: [[6, 'real']],
  },
  {
    name: 'a tab after the closing fence of the properties',
    lines: ['---', 'title: Doc', '# comment', '---\t', '', '# Real'],
    headings: [[6, 'real']],
  },
  {
    name: 'a first fence that is never closed, which starts no properties',
    lines: ['---', 'title: Never closed', '# Looks like yaml', '', '## After'],
    headings: [
      [3, 'looks-like-yaml'],
      [5, 'after'],
    ],
  },
  {
    name: 'a divider further down, which starts no properties',
    lines: ['# Real', '', '---', '', '## After'],
    headings: [
      [1, 'real'],
      [5, 'after'],
    ],
  },
  {
    name: 'hash lines in code',
    lines: ['# Top', '```yaml', '# file.yml', '```', '~~~bash', '# comment', '~~~', '## After'],
    headings: [
      [1, 'top'],
      [8, 'after'],
    ],
  },
  {
    name: 'code that is never closed and takes the rest of the page',
    lines: ['# Real', '', '```js', '# inside', '## still inside'],
    headings: [[1, 'real']],
  },
  {
    name: 'code in a list',
    lines: ['# Top', '', '- ```sh', '  # not a heading', '  ```', '', '## After'],
    headings: [
      [1, 'top'],
      [7, 'after'],
    ],
  },
  {
    name: 'code in a list below the properties',
    lines: ['---', 'title: Doc', '---', '', '- ~~~', '  sample', '  ~~~', '', '# After'],
    headings: [[9, 'after']],
  },
  {
    name: 'Windows line endings',
    lines: ['---\r', 'title: Doc\r', '# comment\r', '---\r', '\r', '# Real\r', '## After\r'],
    headings: [
      [6, 'real'],
      [7, 'after'],
    ],
  },
  {
    name: 'underlined, quoted and listed headings',
    lines: ['---', 'title: Doc', '---', 'Title', '=====', '', '> ## Quoted', '- ## Listed'],
    headings: [
      [4, 'title'],
      [7, 'quoted'],
      [8, 'listed'],
    ],
  },
  {
    name: 'a byte-order mark',
    lines: ['\uFEFF# Title', '', '## After'],
    headings: [
      [1, 'title'],
      [3, 'after'],
    ],
  },
  {
    name: 'a no-break space behind the hashes',
    lines: ['#\u00A0Text', '', '## After'],
    headings: [[3, 'after']],
  },
  {
    name: 'a heading that is commented out',
    lines: ['{/*', '## Setup', '*/}', '', '## Setup'],
    headings: [[5, 'setup']],
  },
  {
    name: 'code, and headings that use the labels it defines',
    lines: ['```', '```', '## [1.2.0][plan]', '## Limits[^1]', '', '[plan]: ./plan.md', '[^1]: x'],
    headings: [
      [3, '1-2-0'],
      [4, 'limits'],
    ],
  },
  {
    name: 'stray closing tags between its blocks',
    lines: ['# One', '', '</Note>', '', '', '> ## Two', '', '</Note>', '', 'Three', '==='],
    headings: [
      [1, 'one'],
      [6, 'two'],
      [10, 'three'],
    ],
  },
  {
    name: 'a stray closing tag below a component',
    lines: ['<Callout>', '## Setup', '</Callout>', '', '</Note>', '', '> ## Quoted'],
    headings: [
      [2, 'setup'],
      [7, 'quoted'],
    ],
  },
  {
    name: 'a closing tag indented under a list',
    lines: ['<Tabs>', '<Tab label="A">', '## Install', '', '- item', '', '  </Tab>', '</Tabs>'],
    headings: [[3, 'install']],
  },
  {
    name: 'crossed tags inside a component',
    lines:
      'Title\n===\n\n<Card>\n## Kept\n\n<Tabs>\n<Tab>\n## Broken\n</Tabs>\n</Tab>\n\n</Card>\n\n## After'.split(
        '\n',
      ),
    headings: [
      [1, 'title'],
      [5, 'kept'],
      [15, 'after'],
    ],
  },
  {
    name: 'a component that never closes above a stray closing tag',
    lines: ['> ## Quoted', '', '<Tabs>', '<Tab>text</Tabs>', '', '</Note>'],
    headings: [[1, 'quoted']],
  },
  {
    name: 'a component that closes inside a sentence',
    lines: ['<Note>', '', '## Inside', '', 'text</Note>', '', '## After'],
    headings: [[7, 'after']],
  },
  {
    name: 'a component that stays open below a stray closing tag',
    lines: ['</Note>', '', '> ## One', '', '<Note>', '', '<Note>', '', '</Note>'],
    headings: [],
  },
  {
    name: 'more broken blocks than the visual editor splits around',
    lines: Array.from({ length: 25 }, (_, step) => [
      '</Note>',
      '',
      `> ## Step ${step + 1}`,
      '',
    ]).flat(),
    headings: Array.from({ length: 19 }, (_, step) => [4 * step + 3, `step-${step + 1}`] as const),
  },
  {
    name: 'more stray tags inside sentences than the visual editor splits around',
    lines: Array.from({ length: 25 }, (_, step) => [
      'End with </Note>.',
      '',
      `## Step ${step + 1}`,
      '',
    ]).flat(),
    headings: Array.from({ length: 19 }, (_, step) => [4 * step + 3, `step-${step + 1}`] as const),
  },
  {
    name: 'a component that stays open and more link definitions than can be read again',
    lines: [
      ...`<Note>\n\n<Note>\n\n</Note>\n\n[plan]: ./${'plan'.repeat(1500)}.md\n`.split('\n'),
      ...Array.from({ length: 60 }, (_, step) => [`## Step ${step + 1}`, '']).flat(),
    ],
    headings: Array.from({ length: 43 }, (_, step) => [2 * step + 9, `step-${step + 1}`] as const),
  },
  {
    name: 'a note that holds a heading above a stray closing tag',
    lines: ['Text[^1]', '', '[^1]: # "Note"', '', '</Note>', '', '## After'],
    headings: [
      [3, 'note'],
      [7, 'after'],
    ],
  },
  {
    name: 'an indented title that a note above the stray closing tag would take in',
    lines: ['Text[^1]', '', '[^1]: Note', '', '</Note>', '', '    Title', '==='],
    headings: [[7, 'title']],
  },
  {
    name: 'quotes nested deeper than can be read',
    lines: [`${'> '.repeat(10_000)}deep`, '', '> ## After'],
    headings: [[3, 'after']],
  },
  { name: 'nothing but source text', lines: ['</Note>', '## Setup'], headings: [] },
  {
    name: 'too much text to read around a third broken block',
    lines:
      `> ## Before\n\n</Note>\n\n> ## Between\n\n</Note>\n\n> ## Too late\n\n</Note>\n\n## Source\n\n${'word '.repeat(30_000)}`.split(
        '\n',
      ),
    headings: [
      [1, 'before'],
      [5, 'between'],
    ],
  },
  { name: 'no heading', lines: ['Just prose.', '', 'More prose.'], headings: [] },
];

function visualEditorSlugs(page: string): string[] {
  const { body } = stripFrontmatter(page);
  const doc = getSchema(sharedExtensions).nodeFromJSON(
    getSharedMarkdownManager().parseWithFallback(body),
  );
  return headingAnchorTargets(doc).map(({ id }) => id);
}

test.each(PAGES)(
  'both editors and the server list the same headings on a page with $name',
  ({ lines, headings }) => {
    const page = Text.of([...lines]);
    const slugs = headings.map(([, slug]) => slug);

    expect(
      sourceHeadingLines(page).map(({ from, slug }) => [page.lineAt(from).number, slug]),
    ).toEqual(headings);
    expect(sourceHeadingLines(page).every(({ from }) => page.lineAt(from).from === from)).toBe(
      true,
    );
    expect(extractHeadings(lines.join('\n')).map(({ slug }) => slug)).toEqual(slugs);
    expect(visualEditorSlugs(lines.join('\n'))).toEqual(slugs);
  },
);

const HEADINGS: readonly (readonly [heading: string, id: string])[] = [
  ['[1.2.0](https://example.com) (2026-01-02)', '1-2-0-2026-01-02'],
  ['[Guide](<https://example.com/a b> "The guide")', 'guide'],
  ['[**Bold** name](https://example.com)', 'bold-name'],
  ['https://example.com/a', 'https-example-com-a'],
  ['![Logo](logo.png) Product', 'product'],
  ['Notes for [[people/ada|Ada]] today', 'notes-for-today'],
  ['See ![[plan.pdf]]', 'see-plan-pdf'],
  ['Owned by <@usr_7km2xp9qa4ls>', 'owned-by'],
  ['Plan #draft', 'plan'],
  ['Area $x$ now', 'area-now'],
  ['One<br>two', 'onetwo'],
  ['<u>Under</u> line', 'under-line'],
  ['**Open**Knowledge', 'openknowledge'],
  ['`[a](b)` syntax', 'a-b-syntax'],
  ['Press <kbd>K</kbd>', 'press-kbd-k-kbd'],
  ['\\[Guide](b)', 'guide-b'],
  ['**Open&#32;**now', 'open-now'],
  ['[1.2.0][plan] (2026-01-02)', '1-2-0-2026-01-02-1'],
  ['Setup [![build](https://example.com/b.svg)][plan]', 'setup'],
  ['Limits[^1]', 'limits'],
  ['All `Scope`s', 'all-scopes'],
  ['==Open==Knowledge', 'openknowledge-1'],
  ['<img src="./logo.svg" height="25" /> Product', 'product-1'],
  ['Write `use #draft`', 'write-use-draft'],
  ['Read [Beta](coming soon)', 'read-beta-coming-soon'],
  ['From $5 to $6', 'from-5-to-6'],
  ['Paper$12. Each roll 18$', 'paper-12-each-roll-18'],
  ['`Price$12 per roll 18$`', 'price-12-per-roll-18'],
  ['Paper $12 a `roll` or 18$', 'paper-12-a-roll-or-18'],
  ['Budget $8 today, $12. Each roll 18$ total', 'budget-8-today-12-each-roll-18-total'],
  ['Rolls $$12 each roll 18$$ now', 'rolls-now'],
  ['Pay \\$$12 each roll 18$ now', 'pay-12-each-roll-18-now'],
  ['indexOf(value[, start][, end])', 'indexof-value-start-end'],
  ['matrix[0][1]', 'matrix-0-1'],
  ['[1.2.0][label]', '1-2-0-label'],
  ['Limits[^2]', 'limits-2'],
  ['[Guide][Straße]', 'guide-1'],
  ['[Guide](./guide.md (The guide))', 'guide-2'],
  ['The <u> tag', 'the-u-tag'],
  ['[[Plan]]', 'plan-1'],
  ['[[Plan|My plan]]', 'my-plan'],
  ['[[Plan#Setup]]', 'plan-setup'],
  ['![Logo](logo.png)', 'logo'],
  ['![Logo](logo(1).png)', 'logo-1'],
  ['![](assets/logo%20dark.png "Logo")', 'logo-dark-png'],
  ['[![build](https://example.com/b.svg)][plan]', 'build'],
  ['#draft', 'draft'],
  ['$x$', 'x'],
  ['<@usr_7km2xp9qa4ls>', 'usr-7km2xp9qa4ls'],
  ['[https://example.com/b]', 'https-example-com-b'],
  ['Contact [ada@example.com]', 'contact-ada-example-com'],
  ['See "www.example.com" for **details**', 'see-www-example-com-for-details'],
];

test('the server gives a heading the ID that the visual editor gives it, whatever is written in it', () => {
  const page = `${HEADINGS.map(([heading]) => `## ${heading}`).join('\n\n')}\n\n[plan]: ./plan.md\n\n[Straße]: ./street.md\n\n[^1]: A note.\n`;
  const withHeadings = (ids: readonly string[]) => ids.map((id, at) => [HEADINGS[at]?.[0], id]);

  expect(withHeadings(visualEditorSlugs(page))).toEqual(HEADINGS);
  expect(withHeadings(extractHeadings(page).map(({ slug }) => slug))).toEqual(HEADINGS);
});

test('the server gives a heading that ID on a page of its own as well', () => {
  const pages = HEADINGS.map(([heading]) => `## ${heading}\n`);

  expect(pages.map((page) => [page, extractHeadings(page).map(({ slug }) => slug)])).toEqual(
    pages.map((page) => [page, visualEditorSlugs(page)]),
  );
});

const PUBLISHED = '---\ntitle: Garden\n---\n\n# Beds\n\nMint.\n\n## Roses\n\n## Lawn';

test.each<{ edit: string; page: string; lines: readonly string[] }>([
  { edit: 'nothing', page: PUBLISHED, lines: ['# Beds', '## Roses', '## Lawn'] },
  {
    edit: 'a letter in a paragraph',
    page: PUBLISHED.replace('Mint.', 'Mints.'),
    lines: ['# Beds', '## Roses', '## Lawn'],
  },
  {
    edit: 'a section added above',
    page: PUBLISHED.replace('# Beds', '# Tools\n\nA spade.\n\n# Beds'),
    lines: ['# Beds', '## Roses', '## Lawn'],
  },
  {
    edit: 'a paragraph taken out',
    page: PUBLISHED.replace('Mint.\n\n', ''),
    lines: ['# Beds', '## Roses', '## Lawn'],
  },
  {
    edit: 'a heading typed over',
    page: PUBLISHED.replace('## Roses', '## Old roses'),
    lines: ['# Beds', '## Old roses', '## Lawn'],
  },
  {
    edit: 'Windows line ends in what was read, and a paragraph added',
    page: PUBLISHED.replace('## Roses', 'Thyme.\n\n## Roses'),
    lines: ['# Beds', '## Roses', '## Lawn'],
  },
])('the headings the outline shows are found again after $edit', ({ edit, page, lines }) => {
  const read = edit.startsWith('Windows') ? PUBLISHED.replaceAll('\n', '\r\n') : PUBLISHED;
  const doc = Text.of(page.split('\n'));

  const found = publishedHeadingLines(doc, { source: read, ...readHeadings(read) });

  expect(found.map(({ slug }) => slug)).toEqual(['beds', 'roses', 'lawn']);
  expect(found.map(({ from }) => doc.lineAt(from).text)).toEqual(lines);
  expect(found.every(({ from }) => doc.lineAt(from).from === from)).toBe(true);
});

test('a page that is only scrolled is not compared with its outline again', () => {
  const doc = Text.of(PUBLISHED.split('\n'));
  const read = { source: PUBLISHED, ...readHeadings(PUBLISHED) };
  const found = publishedHeadingLines(doc, read);

  expect(publishedHeadingLines(doc, read)).toBe(found);
  expect(publishedHeadingLines(doc.append(Text.of(['', ''])), read)).not.toBe(found);
});

test('headings whose text is gone stay within the page, in order', () => {
  const doc = Text.of(['# Beds']);
  const found = publishedHeadingLines(doc, { source: PUBLISHED, ...readHeadings(PUBLISHED) });
  expect(found.map(({ from }) => from)).toEqual([0, 0, 0]);
});

test('an edit is seen at once, and an undo of it as well', () => {
  const slugs = (page: Text) => sourceHeadingLines(page).map(({ slug }) => slug);
  const before = Text.of(['# One', '', '## Two']);
  const after = before.append(Text.of(['', '## Three']));

  expect(slugs(before)).toEqual(['one', 'two']);
  expect(slugs(after)).toEqual(['one', 'two', 'three']);
  expect(slugs(before)).toEqual(['one', 'two']);
});

test('a slide setting with the same name as a heading does not take its source link', () => {
  const page = Text.of([
    '---',
    'slides: true',
    '---',
    '# Orbit',
    '',
    '---',
    'layout: center',
    '---',
    '',
    '# Layout Center',
  ]);
  expect(
    sourceHeadingLines(page).map(({ from, slug }) => [page.lineAt(from).number, slug]),
  ).toEqual([
    [4, 'orbit'],
    [10, 'layout-center'],
  ]);
});

test('a page that shows slide settings in its text lists the headings the Outline lists', () => {
  const markdown = [
    '---',
    'title: Notes',
    '---',
    '---',
    'slides: true',
    '# Intro',
    '---',
    '',
    '# Setup',
  ].join('\n');
  const inSource = sourceHeadingLines(Text.of(markdown.split('\n')));
  expect(inSource.map(({ slug }) => slug)).toEqual(['intro', 'setup']);
  expect(extractHeadings(markdown).map(({ slug }) => slug)).toEqual(['intro', 'setup']);
});
