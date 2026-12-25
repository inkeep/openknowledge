import { Text } from '@codemirror/state';
import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { getSchema } from '@tiptap/core';
import { expect, test } from 'vitest';
import { headingAnchorTargets } from './extensions/heading-anchors';
import { sourceHeadingLines } from './source-heading-lines';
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
  { name: 'no heading', lines: ['Just prose.', '', 'More prose.'], headings: [] },
];

test.each(PAGES)(
  'the Markdown editor and the server list the same headings on a page with $name',
  ({ lines, headings }) => {
    const page = Text.of([...lines]);

    expect(
      sourceHeadingLines(page).map(({ from, slug }) => [page.lineAt(from).number, slug]),
    ).toEqual(headings);
    expect(sourceHeadingLines(page).every(({ from }) => page.lineAt(from).from === from)).toBe(
      true,
    );
    expect(extractHeadings(lines.join('\n')).map(({ slug }) => slug)).toEqual(
      headings.map(([, slug]) => slug),
    );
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
];

test('the server gives a heading the ID that the visual editor gives it, whatever is written in it', () => {
  const page = `${HEADINGS.map(([heading]) => `## ${heading}`).join('\n\n')}\n\n[plan]: ./plan.md\n\n[^1]: A note.\n`;
  const doc = getSchema(sharedExtensions).nodeFromJSON(
    getSharedMarkdownManager().parseWithFallback(page),
  );
  const withHeadings = (ids: readonly string[]) => ids.map((id, at) => [HEADINGS[at]?.[0], id]);

  expect(withHeadings(headingAnchorTargets(doc).map(({ id }) => id))).toEqual(HEADINGS);
  expect(withHeadings(extractHeadings(page).map(({ slug }) => slug))).toEqual(HEADINGS);
});

test('an edit is seen at once, and an undo of it as well', () => {
  const slugs = (page: Text) => sourceHeadingLines(page).map(({ slug }) => slug);
  const before = Text.of(['# One', '', '## Two']);
  const after = before.append(Text.of(['', '## Three']));

  expect(slugs(before)).toEqual(['one', 'two']);
  expect(slugs(after)).toEqual(['one', 'two', 'three']);
  expect(slugs(before)).toEqual(['one', 'two']);
});
