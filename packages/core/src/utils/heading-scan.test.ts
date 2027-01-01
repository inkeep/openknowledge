import { describe, expect, test } from 'vitest';
import { findMarkdownHeading } from './heading-links.ts';
import {
  extractHeadings,
  pageBlocks,
  resolveHeadingMentions,
  scanHeadingLine,
} from './heading-scan.ts';

describe('resolveHeadingMentions', () => {
  const names = new Map([
    ['usr_7km2xp9qa4ls', 'Alex'],
    ['usr_123456789abc', 'Grace'],
  ]);
  const resolveName = (id: string) => names.get(id) ?? 'Unknown';

  test('resolves multiple people without changing the surrounding Markdown', () => {
    expect(
      resolveHeadingMentions('**<@usr_7km2xp9qa4ls>** and <@usr_123456789abc>', resolveName),
    ).toBe('**Alex** and Grace');
  });

  test('keeps escaped, inline-code, and invalid tokens literal', () => {
    const text = '\\<@usr_7km2xp9qa4ls> `<@usr_7km2xp9qa4ls>` <@bad> <@usr_7km2xp9qa4ls>';
    expect(resolveHeadingMentions(text, resolveName)).toBe(
      '\\<@usr_7km2xp9qa4ls> `<@usr_7km2xp9qa4ls>` <@bad> Alex',
    );
  });

  test('does not resolve tokens in link destinations', () => {
    expect(
      resolveHeadingMentions('[person](https://example.com/<@usr_7km2xp9qa4ls>)', resolveName),
    ).toBe('[person](https://example.com/<@usr_7km2xp9qa4ls>)');
  });

  test('uses the resolver fallback for a person missing from the directory', () => {
    expect(resolveHeadingMentions('Owner <@usr_unknown12345>', resolveName)).toBe('Owner Unknown');
  });
});

function counts(): Map<string, number> {
  return new Map();
}

describe('scanHeadingLine', () => {
  test('reports level, trimmed text, and slug for an accepted line', () => {
    expect(scanHeadingLine('## Section 8.9', counts())).toEqual({
      level: 2,
      text: 'Section 8.9',
      slug: 'section-8-9',
    });
  });

  test('reads a highlight written as a tag like one written with signs', () => {
    expect(scanHeadingLine('# <mark>PORT</mark>=400', counts())?.slug).toBe('port-400');
    expect(scanHeadingLine('# ==PORT== now', counts())?.slug).toBe('port-now');
  });

  test('makes the slug from the text a reader sees and leaves the returned text as written', () => {
    expect(scanHeadingLine('# [Guide](https://example.test/guide)', counts())).toEqual({
      level: 1,
      text: '[Guide](https://example.test/guide)',
      slug: 'guide',
    });
  });

  test('takes words between two dollar signs into the slug, and leaves a formula out', () => {
    expect(scanHeadingLine('# Paper $12. Each roll 18$', counts())?.slug).toBe(
      'paper-12-each-roll-18',
    );
    expect(scanHeadingLine('# Mass $E = mc^2$ here', counts())?.slug).toBe('mass-here');
    expect(scanHeadingLine('# Costs $5 for each user ($x$ users)', counts())?.slug).toBe(
      'costs-5-for-each-user-users',
    );
    expect(scanHeadingLine('# Rolls $$12 each roll 18$$ now', counts())?.slug).toBe('rolls-now');
  });

  test('keeps a heading that shows no text of its own', () => {
    expect(scanHeadingLine('## [[people/ada]]', counts())?.slug).toBe('people-ada');
    expect(scanHeadingLine('## ![Logo](logo.png)', counts())?.slug).toBe('logo');
  });

  test('accepts every ATX level from 1 to 6', () => {
    const levels = ['# One', '## Two', '### Three', '#### Four', '##### Five', '###### Six'].map(
      (line) => scanHeadingLine(line, counts())?.level,
    );

    expect(levels).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test('rejects a seventh hash', () => {
    expect(scanHeadingLine('####### Seven', counts())).toBeNull();
  });

  test('trims padding around the heading text', () => {
    expect(scanHeadingLine('##   Padded heading   ', counts())).toEqual({
      level: 2,
      text: 'Padded heading',
      slug: 'padded-heading',
    });
  });

  test('accepts a tab between the hashes and the text', () => {
    expect(scanHeadingLine('#\tTabbed', counts())?.slug).toBe('tabbed');
  });

  test('tolerates a trailing carriage return', () => {
    expect(scanHeadingLine('# Intro\r', counts())).toEqual({
      level: 1,
      text: 'Intro',
      slug: 'intro',
    });
  });

  test('rejects hashes with no separating whitespace', () => {
    expect(scanHeadingLine('#NoSpace', counts())).toBeNull();
  });

  test('rejects an indented hash line', () => {
    expect(scanHeadingLine('  # Indented', counts())).toBeNull();
  });

  test('rejects hashes followed by no text', () => {
    expect(scanHeadingLine('### ', counts())).toBeNull();
    expect(scanHeadingLine('###   ', counts())).toBeNull();
    expect(scanHeadingLine('#', counts())).toBeNull();
  });

  test('rejects a heading whose text slugs to nothing', () => {
    expect(scanHeadingLine('## ---', counts())).toBeNull();
    expect(scanHeadingLine('## ***', counts())).toBeNull();
    expect(scanHeadingLine('## 🎉', counts())).toBeNull();
  });

  test('rejects a line with no hashes at all', () => {
    expect(scanHeadingLine('Plain paragraph', counts())).toBeNull();
    expect(scanHeadingLine('', counts())).toBeNull();
  });

  test('disambiguates repeated slugs through the caller-supplied counter map', () => {
    const shared = counts();

    expect(scanHeadingLine('# Intro', shared)?.slug).toBe('intro');
    expect(scanHeadingLine('## Intro', shared)?.slug).toBe('intro-1');
    expect(scanHeadingLine('### intro', shared)?.slug).toBe('intro-2');
  });

  test('a rejected line does not consume a slug count', () => {
    const shared = counts();

    expect(scanHeadingLine('## ---', shared)).toBeNull();
    expect(scanHeadingLine('#NotAHeading', shared)).toBeNull();
    expect(scanHeadingLine('# Intro', shared)?.slug).toBe('intro');
  });

  test('slugs non-ASCII text without transliterating it away', () => {
    expect(scanHeadingLine('## 東京', counts())?.slug).toBe('東京');
    expect(scanHeadingLine('## Café', counts())?.slug).toBe('cafe');
  });
});

describe('extractHeadings', () => {
  test.each(['```', '~~~'])('lists headings after a closed %s block in a list', (fence) => {
    const content = [`- ${fence}`, '  sample', `  ${fence}`, '', '# Summit', '', '## Valley'].join(
      '\n',
    );

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Summit', slug: 'summit' },
      { level: 2, text: 'Valley', slug: 'valley' },
    ]);
  });

  test('keeps a subsequent fenced example out of repeated heading slugs', () => {
    const content = [
      '1. ~~~',
      '   sample',
      '   ~~~~',
      '',
      '~~~~',
      '# Literal',
      '# Summit',
      '~~~~',
      '',
      '# Summit',
      '',
      '## Summit',
    ].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Summit', slug: 'summit' },
      { level: 2, text: 'Summit', slug: 'summit-1' },
    ]);
  });

  test.each([
    {
      name: 'an indented code block between tags under a list item',
      lines: ['- a', '<Note>', '  ```sh', '# comment', '  ```', '</Note>'],
    },
    {
      name: 'an indented code block after a math block under a list item',
      lines: ['- a', '$$', 'x', '$$', '  ```sh', '# comment', '  ```'],
    },
    {
      name: 'a list that starts at 2 right after a math block',
      lines: ['$$', 'x', '$$', '2. ~~~', '   sample', '   ~~~'],
    },
    {
      name: 'a list item whose quote continues on an unindented line',
      lines: ['- > quote', 'lazy', '  ~~~', '  sample', '    ~~~'],
    },
    {
      name: 'a closing fence indented four columns',
      lines: ['```bash', 'npm i', '    ```'],
    },
    {
      name: 'a code block that starts on the line of a footnote',
      lines: ['Text[^1]', '', '[^1]: ```sh', '    npm i', '    ```'],
    },
    {
      name: 'a code block on a page with lone carriage returns',
      lines: ['one\rtwo\rthree', '', '```sh', '# comment', '```'],
    },
    {
      name: 'a closing fence indented four columns on a page with an unmatched brace',
      lines: ['a {b', '', '```bash', 'npm i', '    ```'],
    },
    {
      name: 'a code block in a list on a page with a stray closing tag',
      lines: ['</Note>', '', '- ```sh', '  sample', '  ```'],
    },
  ])('lists only the heading below $name', ({ lines }) => {
    expect(extractHeadings([...lines, '', '# After'].join('\n'))).toEqual([
      { level: 1, text: 'After', slug: 'after' },
    ]);
  });

  test('lists underlined, quoted, listed and indented headings in page order with their levels', () => {
    const content = [
      'Rollout',
      '-------',
      '2. ~~~',
      '   # sample',
      '   ~~~',
      '',
      '[plan]: ./plan.md',
      'A title on',
      'two lines',
      '===',
      '',
      '> ## Quoted',
      '',
      '- ### Listed',
      '',
      '   #### Indented #### ',
      '',
      '%%',
      'Noted',
      '---',
      '%%',
      '',
      '## Rollout',
    ].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 2, text: 'Rollout', slug: 'rollout' },
      { level: 1, text: 'A title on two lines', slug: 'a-title-on-two-lines' },
      { level: 2, text: 'Quoted', slug: 'quoted' },
      { level: 3, text: 'Listed', slug: 'listed' },
      { level: 4, text: 'Indented', slug: 'indented' },
      { level: 2, text: 'Noted', slug: 'noted' },
      { level: 2, text: 'Rollout', slug: 'rollout-1' },
    ]);
  });

  test('leaves out the closing hashes of a heading on an ordinary page', () => {
    expect(extractHeadings('## Rollout ##\n\n## C#').map(({ text }) => text)).toEqual([
      'Rollout',
      'C#',
    ]);
  });

  test('joins the lines of a wrapped title with one space under Windows line endings', () => {
    expect(extractHeadings('A title on\r\ntwo lines\r\n===\r\n')).toEqual([
      { level: 1, text: 'A title on two lines', slug: 'a-title-on-two-lines' },
    ]);
  });

  test('gives a wrapped title in a quote as written, without the marks of the quote', () => {
    const content = '> Press <Kbd>K</Kbd> or `a\n> b` for **more  \n> of** it\\\n> now\n> ===\n';

    expect(extractHeadings(content).map(({ text }) => text)).toEqual([
      'Press <Kbd>K</Kbd> or `a b` for **more<br>of** it<br>now',
    ]);
  });

  test('begins a title below the closing tag of a folded section', () => {
    const content = '<details>\n<summary>More</summary>\n\n- one\n</details>\nNext\n---\n';

    expect(extractHeadings(content)).toEqual([{ level: 2, text: 'Next', slug: 'next' }]);
  });

  test('lists headings after a line of inline code with triple backticks', () => {
    const content = ['```trail```', '', '# Summit', '', '## Valley'].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Summit', slug: 'summit' },
      { level: 2, text: 'Valley', slug: 'valley' },
    ]);
  });

  test('deduplicates repeated heading slugs and strips frontmatter before scanning', () => {
    const content = [
      '---',
      'title: Duplicate Heading Test',
      '---',
      '',
      '# Notes',
      '',
      '## Notes',
      '',
      '## 東京',
      '',
      '## 東京',
    ].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Notes', slug: 'notes' },
      { level: 2, text: 'Notes', slug: 'notes-1' },
      { level: 2, text: '東京', slug: '東京' },
      { level: 2, text: '東京', slug: '東京-1' },
    ]);
  });

  test('ignores `#` comments inside fenced code blocks (parity with TipTap DOM output)', () => {
    const content = [
      '# Top',
      '',
      '## Section 8.9',
      '',
      '```yaml',
      '# electron-builder.yml',
      'appId: com.example',
      '```',
      '',
      '## Section 9 Risks',
      '',
      '## Section 10 Decision Log',
    ].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Top', slug: 'top' },
      { level: 2, text: 'Section 8.9', slug: 'section-8-9' },
      { level: 2, text: 'Section 9 Risks', slug: 'section-9-risks' },
      { level: 2, text: 'Section 10 Decision Log', slug: 'section-10-decision-log' },
    ]);
  });

  test('ignores `#` comments inside tilde-fenced code blocks too', () => {
    const content = ['# Top', '~~~bash', '# not a heading', '~~~', '## After'].join('\n');
    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Top', slug: 'top' },
      { level: 2, text: 'After', slug: 'after' },
    ]);
  });

  test('an unclosed fence swallows the rest of the document', () => {
    const content = ['# Real', '```js', '# inside', '## still inside'].join('\n');
    expect(extractHeadings(content)).toEqual([{ level: 1, text: 'Real', slug: 'real' }]);
  });

  test('strips frontmatter whose opening fence carries a trailing space', () => {
    const content = [
      '--- ',
      'title: Fence hazard',
      '# yaml comment, not a heading',
      '---',
      '',
      '# Real Heading',
    ].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Real Heading', slug: 'real-heading' },
    ]);
  });

  test('strips frontmatter whose opening fence carries a trailing tab', () => {
    const content = [
      '---\t',
      'title: Fence hazard',
      '# yaml comment, not a heading',
      '---',
      '',
      '# Real Heading',
    ].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Real Heading', slug: 'real-heading' },
    ]);
  });

  test('strips frontmatter whose closing fence carries trailing whitespace', () => {
    const content = [
      '---',
      'title: Fence hazard',
      '# yaml comment, not a heading',
      '--- ',
      '',
      '# Real Heading',
    ].join('\n');

    expect(extractHeadings(content)).toEqual([
      { level: 1, text: 'Real Heading', slug: 'real-heading' },
    ]);
  });
});

describe('findMarkdownHeading', () => {
  const definition = '[plan]: ./plan.md';

  test.each([
    { heading: 'Using _Deno.run_', address: 'using-denorun' },
    { heading: 'Using __Deno.run__ and *Node.js*', address: 'using-denorun-and-nodejs' },
    { heading: '[1.2.0][plan]', address: '120', below: definition },
    { heading: '[1.2.0][plan]', address: '120plan' },
    { heading: 'Node\\.js', address: 'nodejs' },
    { heading: '\\[2.1.0\\] - 2024-01-01', address: '210---2024-01-01' },
    { heading: 'What&rsquo;s new?', address: 'whats-new' },
    { heading: 'Q&amp;A v2.1', address: 'qa-v21' },
    { heading: 'Node.js ![Badge](https://example.com/badge.svg)', address: 'nodejs-' },
    { heading: 'Node.js ![Badge][plan]', address: 'nodejs-', below: definition },
    { heading: 'The `my_app.run` command', address: 'the-my_apprun-command' },
    { heading: 'Node.js<br>setup', address: 'nodejssetup' },
    { heading: 'Node.js and `<br>`', address: 'nodejs-and-br' },
  ])(
    'finds both headings written as $heading by their GitHub address $address',
    ({ heading, address, below = 'The end.' }) => {
      const page = `# Title\n\n## ${heading}\n\n## ${heading}\n\n${below}\n`;
      const { headings } = pageBlocks(page);

      expect(findMarkdownHeading(headings, address, page)?.line).toBe(2);
      expect(findMarkdownHeading(headings, `${address}-1`, page)?.line).toBe(4);
      expect(findMarkdownHeading(headings, `${address}-2`, page)).toBeUndefined();
    },
  );

  test('finds a heading by its GitHub address on a page with a broken component', () => {
    const page = `</Note>\n\n## _Node.js_\n\n[plan]: {open\n\n<Note>\n\n## CI/CD\n`;
    const { headings } = pageBlocks(page);

    expect(findMarkdownHeading(headings, 'nodejs', page)?.line).toBe(2);
  });
});

test('only what a slide shows claims a heading or its link in a deck', () => {
  const body = [
    '# Orbit',
    '',
    '---',
    'layout: center',
    'transition: fade',
    '---',
    '',
    'Planets',
    '===',
    '',
    'Rings',
    '--',
    '',
    'Satellites',
    '---',
    '',
    '---',
    '# Orbit',
    'layout: cover',
    '---',
    '# Orbit',
  ].join('\r\n');
  expect(extractHeadings(`---\r\nslides: true\r\n---\r\n${body}`)).toEqual([
    { level: 1, text: 'Orbit', slug: 'orbit' },
    { level: 1, text: 'Planets', slug: 'planets' },
    { level: 2, text: 'Rings', slug: 'rings' },
    { level: 1, text: 'Orbit', slug: 'orbit-1' },
  ]);
  expect(extractHeadings(`---\nslides: "true"\n---\n${body}`)).toEqual(extractHeadings(body));
});

test.each([
  ['opens with a YAML example', '', ['```yaml', 'marker: "```"', '```', '', '# Introduction']],
  ['is empty', '', ['---', '', '# Introduction', '', 'A --- B']],
  [
    'closes its settings in the middle of a line',
    '',
    ['---', 'layout: center---', '# Introduction', '', '---', '', 'Text'],
  ],
  ['follows a byte order mark', '\uFEFF', ['# Introduction', '', '---', 'layout: end', '---']],
  [
    'has deeply nested settings',
    '',
    ['---', `${'- '.repeat(20_000)}x`, 'k: v', '---', '# Introduction'],
  ],
])('a deck keeps its headings when the first slide %s', (_, start, slides) => {
  const deck = `${start}${['---', 'slides: true', '---', ...slides].join('\n')}`;
  expect(extractHeadings(deck).map(({ text }) => text)).toEqual(['Introduction']);
});

test.each([
  ['in quotes', '"slides": true', ['Introduction']],
  ['in capitals with a comment', "'slides' : TRUE # talk", ['Introduction']],
  ['twice', 'slides: true\nslides: true', ['Introduction']],
  ['inside another property', 'talk:\n  slides: true', ['layout: center', 'Introduction']],
])('a header that says slides: true %s', (_, header, headings) => {
  const page = `---\n${header}\n---\n---\nlayout: center\n---\n# Introduction`;
  expect(extractHeadings(page).map(({ text }) => text)).toEqual(headings);
});
