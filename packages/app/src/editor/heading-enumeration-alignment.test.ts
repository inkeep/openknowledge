import { EditorState } from '@codemirror/state';
import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { extractHeadings } from '@inkeep/openknowledge-core/utils/heading-scan';
import { getSchema } from '@tiptap/core';
import { describe, expect, test } from 'vitest';
import { headingAnchorTargets } from './extensions/heading-anchors';
import { type SourceHeadingLine, sourceHeadingLines } from './source-heading-lines';
import { getSharedMarkdownManager } from './utils/md-singleton';

interface Case {
  name: string;
  lines: string[];
}

const CASES: Case[] = [
  {
    name: 'an ordinary document spanning every heading level',
    lines: [
      '# Title',
      '',
      'Intro prose.',
      '',
      '## Section',
      '',
      '### Subsection',
      '',
      '#### Deeper',
      '',
      '##### Deeper still',
      '',
      '###### Deepest',
      '',
      'Closing prose.',
    ],
  },
  {
    name: 'duplicate heading text, ASCII and non-ASCII',
    lines: ['# Notes', '', '## Notes', '', '## 東京', '', '## 東京', '', '## notes'],
  },
  {
    name: 'hashes with no heading text',
    lines: ['# Real', '', '### ', '', '###   ', '', '## After'],
  },
  {
    name: 'heading text that slugs to nothing',
    lines: ['# Real', '', '## ---', '', '## ***', '', '## After'],
  },
  {
    name: 'hashes with no separating whitespace',
    lines: ['# Real', '', '#NoSpace', '', '## After'],
  },
  {
    name: 'a seventh hash',
    lines: ['# Real', '', '####### Seven', '', '## After'],
  },
  {
    name: 'an indented hash line',
    lines: ['# Real', '', '  ## Indented', '', '## After'],
  },
  {
    name: 'frontmatter containing a YAML comment',
    lines: ['---', 'title: Doc', '# yaml comment, not a heading', '---', '', '# Real Heading'],
  },
  {
    name: 'frontmatter whose opening fence carries a trailing space',
    lines: ['--- ', 'title: Doc', '# yaml comment, not a heading', '---', '', '# Real Heading'],
  },
  {
    name: 'frontmatter whose closing fence carries a trailing tab',
    lines: ['---', 'title: Doc', '# yaml comment, not a heading', '---\t', '', '# Real Heading'],
  },
  {
    name: 'an unclosed leading fence, which is body for both producers',
    lines: ['---', 'title: Never closed', '# Looks like yaml', '', '## After'],
  },
  {
    name: 'a mid-document thematic break',
    lines: ['# Real', '', '---', '', '## After'],
  },
  {
    name: 'a backtick code fence containing a hash line',
    lines: [
      '# Top',
      '',
      '```yaml',
      '# electron-builder.yml',
      'appId: com.example',
      '```',
      '',
      '## After',
    ],
  },
  {
    name: 'a tilde code fence containing a hash line',
    lines: ['# Top', '', '~~~bash', '# not a heading', '~~~', '', '## After'],
  },
  {
    name: 'an unclosed code fence swallowing the rest of the document',
    lines: ['# Real', '', '```js', '# inside', '## still inside'],
  },
  {
    name: 'a code fence in a list containing a hash line',
    lines: ['# Top', '', '- ```sh', '  # not a heading', '  ```', '', '## After'],
  },
  {
    name: 'a code fence in a list after frontmatter',
    lines: ['---', 'title: Doc', '---', '', '- ~~~', '  sample', '  ~~~', '', '# After'],
  },
  {
    name: 'CRLF line endings',
    lines: ['# Intro\r', '\r', '## Details\r', ''],
  },
  {
    name: 'CRLF line endings with an in-frontmatter hash',
    lines: ['---\r', 'title: Doc\r', '# yaml comment, not a heading\r', '---\r', '\r', '# Real\r'],
  },
];

describe('client/server heading enumeration agreement', () => {
  for (const { name, lines } of CASES) {
    test(name, () => {
      const md = lines.join('\n');

      const clientDoc = EditorState.create({ doc: md }).doc;
      const client = sourceHeadingLines(clientDoc).map((entry: SourceHeadingLine) => entry.slug);
      const server = extractHeadings(md).map((heading) => heading.slug);

      expect(server.length).toBeGreaterThan(0);
      expect(client).toEqual(server);
    });
  }
});

describe('a listed slug is the id the editor gives that heading', () => {
  const schema = getSchema(sharedExtensions);

  test.each([
    ['a link', '[1.2.0](https://example.com) (2026-01-02)', '1-2-0-2026-01-02'],
    ['a link with a title', '[Guide](<https://example.com/a b> "The guide")', 'guide'],
    ['formatting inside a link', '[**Bold** name](https://example.com)', 'bold-name'],
    ['a bare address', 'https://example.com/a', 'https-example-com-a'],
    ['an image', '![Logo](logo.png) Product', 'product'],
    ['a wiki link', 'Notes for [[people/ada|Ada]] today', 'notes-for-today'],
    ['a file embed', 'See ![[plan.pdf]]', 'see-plan-pdf'],
    ['a mention', 'Owned by <@usr_7km2xp9qa4ls>', 'owned-by'],
    ['a tag', 'Plan #draft', 'plan'],
    ['math', 'Area $x$ now', 'area-now'],
    ['a line break', 'One<br>two', 'onetwo'],
    ['an underline', '<u>Under</u> line', 'under-line'],
    ['bold inside a word', '**Open**Knowledge', 'openknowledge'],
    ['inline code', '`[a](b)` syntax', 'a-b-syntax'],
    ['an unknown inline tag', 'Press <kbd>K</kbd>', 'press-kbd-k-kbd'],
    ['an escaped bracket', '\\[Guide](b)', 'guide-b'],
    ['a character reference for a space', '**Open&#32;**now', 'open-now'],
    ['a reference-style link', '[1.2.0][plan] (2026-01-02)', '1-2-0-2026-01-02'],
    ['a linked badge', 'Setup [![build](https://example.com/b.svg)][plan]', 'setup'],
    ['a footnote', 'Limits[^1]', 'limits'],
    ['a letter after inline code', 'All `Scope`s', 'all-scopes'],
    ['a highlight inside a word', '==Open==Knowledge', 'openknowledge'],
    ['an HTML image', '<img src="./logo.svg" height="25" /> Product', 'product'],
    ['a tag inside inline code', 'Write `use #draft`', 'write-use-draft'],
    [
      'words in brackets before words in parentheses',
      'Read [Beta](coming soon)',
      'read-beta-coming-soon',
    ],
    ['two prices', 'From $5 to $6', 'from-5-to-6'],
    ['a sentence between two prices', 'Paper$12. Each roll 18$', 'paper-12-each-roll-18'],
    ['the same in inline code', '`Price$12 per roll 18$`', 'price-12-per-roll-18'],
    ['inline code between two prices', 'Paper $12 a `roll` or 18$', 'paper-12-a-roll-or-18'],
    [
      'the same after another price',
      'Budget $8 today, $12. Each roll 18$ total',
      'budget-8-today-12-each-roll-18-total',
    ],
    ['words in double dollars', 'Rolls $$12 each roll 18$$ now', 'rolls-now'],
    ['a price behind a written dollar', 'Pay \\$$12 each roll 18$ now', 'pay-12-each-roll-18-now'],
  ])('%s', (_name, heading, slug) => {
    const markdown = `## ${heading}\n\n## ${heading}\n\n[plan]: ./plan.md\n\n[^1]: A note.\n`;
    const doc = schema.nodeFromJSON(getSharedMarkdownManager().parseWithFallback(markdown));

    expect(headingAnchorTargets(doc).map(({ id }) => id)).toEqual([slug, `${slug}-1`]);
    expect(extractHeadings(markdown).map((entry) => entry.slug)).toEqual([slug, `${slug}-1`]);
  });
});
