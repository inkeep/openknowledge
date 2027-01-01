import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { headingAnchorTargets } from '../extensions/heading-anchors';
import { headlessEditor } from '../headless-editor.test-helper';
import { extractDocExcerpt } from './doc-excerpt.ts';

describe('extractDocExcerpt', () => {
  test('strips markdown markup and returns readable prose', () => {
    const md = 'This has **bold**, _italic_, `code`, and a [link](https://example.com) inside.';
    const excerpt = extractDocExcerpt(md);
    expect(excerpt).toBe('This has bold, italic, code, and a link inside.');
  });

  test('shows code and escaped characters as the page does', () => {
    expect(extractDocExcerpt('Uses `<Widget>` and returns `Vec<String>`.')).toBe(
      'Uses <Widget> and returns Vec<String>.',
    );
    expect(extractDocExcerpt('**Run `a*b`** with `[[x]]`, `` `y` `` and \\*Star\\*')).toBe(
      'Run a*b with [[x]], `y` and *Star*',
    );
  });

  test.each([
    'The call returns Vec<String> here.',
    'Replace <name> with yours.',
    'Runs if a <b and c> d.',
    'Takes a Map<string, List<number>> and a Box<T = any>.',
    '<name>',
  ])('keeps the words in angle brackets that the page shows: %s', (line) => {
    expect(extractDocExcerpt(line)).toBe(line);
    expect(extractDocExcerpt(`1. ${line}`)).toBe(line);
    expect(extractDocExcerpt(`> ${line}`)).toBe(line);
  });

  test('shows what holds now where the page crosses out what held before', () => {
    expect(extractDocExcerpt('Entry is ~~£10~~ £5 per family (~~cash~~ card).')).toBe(
      'Entry is £5 per family (card).',
    );
    expect(extractDocExcerpt('~~Closed on Monday~~\n\nOpen every day.')).toBe('Open every day.');
    expect(
      extractDocExcerpt('## Entry ~~£10~~ £5\n\nPay ~~cash~~ by card.', { anchor: 'entry-10-5' }),
    ).toBe('Entry £5 Pay by card.');
  });

  test('shows crossed-out words where the page has no others', () => {
    expect(extractDocExcerpt('# Rota\n\n~~Closed on Monday~~\n\n~~Ask Ana~~')).toBe(
      'Closed on Monday Ask Ana',
    );
  });

  test.each([
    'About ~5 minutes, or ~10 with a pram.',
    'Between ~5 | 10~ and 20.',
    'Entry is ~~£5 per family.',
    'For ~20~25 people.',
    'Type ~~ before and ~~ after the words.',
    'Type ~~before ~~ or ~~ after~~ the words.',
  ])('keeps the tildes that cross nothing out in %s', (line) => {
    expect(extractDocExcerpt(line)).toBe(line);
  });

  test('says who speaks in a transcript', () => {
    expect(extractDocExcerpt('<v Liv Reed>Keep the group cap at 18.</v>')).toBe(
      '<v Liv Reed>Keep the group cap at 18.',
    );
  });

  test('takes a tag for words when its end stands only in code', () => {
    const md = [
      'Replace <name> and <id>, as `<id></id>` shows.',
      '',
      '```xml',
      '<name>Ada</name>',
      '```',
    ].join('\n');
    expect(extractDocExcerpt(md)).toBe('Replace <name> and <id>, as <id></id> shows.');
  });

  test('leaves out the whole address of a link and an image, with the brackets in it', () => {
    const md = '![Plan](./plan(1).png)\n\nRead the [guide](./guide(v2).md) and [more](./a(b.md).';
    expect(extractDocExcerpt(md)).toBe('Read the guide and more.');
  });

  test('leaves out tags, and only as much as each one holds', () => {
    expect(extractDocExcerpt('<u>Under</u>line and\n<b>bold\nwords</b><br>End')).toBe(
      'Underline and bold words End',
    );
    expect(extractDocExcerpt('<sPan hidden>word</sPan>')).toBe('word');
    expect(
      extractDocExcerpt('<Note type="tip">Read <img src="a.png" width="9"> <Badge/> first.</Note>'),
    ).toBe('Read first.');
    expect(
      extractDocExcerpt(
        '<Icon title="a <b then" /> Set <Chart data={[1 > 0]} /> it <Badge style={{ color: "red" }} /> up.',
      ),
    ).toBe('Set it up.');
    expect(extractDocExcerpt('Write to <ada@example.com> or see <https://example.com/a>.')).toBe(
      'Write to ada@example.com or see https://example.com/a.',
    );
  });

  test('shows a pipe in code as the page does, inside a table and outside one', () => {
    const rows = ['Type | Note', '--- | ---', '`string \\| null` | a \\| b'];
    expect(extractDocExcerpt(rows.join('\n'))).toContain(' string | null | a | b');
    expect(extractDocExcerpt(rows.map((row) => `| ${row} |`).join('\n'))).toContain(
      '| string | null | a | b |',
    );
    expect(extractDocExcerpt('Run `grep "a\\|b"` or a \\| b.')).toBe('Run grep "a\\|b" or a | b.');
  });

  test('neither drops nor repeats text around NUL characters', () => {
    expect(extractDocExcerpt('Uses `code`\0 and\0\0 more')).toBe(
      'Uses code\uFFFD and\uFFFD\uFFFD more',
    );
  });

  test('decodes character references in the preview', () => {
    expect(extractDocExcerpt('&#x20; hi &amp; bye')).toBe('hi & bye');
  });

  test('skips a leading title heading and previews the opening body', () => {
    const md = '# Project Phoenix\n\nThe rollout plan for the new billing service.';
    const excerpt = extractDocExcerpt(md);
    expect(excerpt).toBe('The rollout plan for the new billing service.');
    expect(excerpt).not.toContain('Project Phoenix');
  });

  test('strips frontmatter before extracting the excerpt', () => {
    const md = '---\ntitle: Secret Title\ntags: [a, b]\n---\nVisible body prose here.';
    const excerpt = extractDocExcerpt(md);
    expect(excerpt).toBe('Visible body prose here.');
    expect(excerpt).not.toContain('Secret Title');
    expect(excerpt).not.toContain('tags');
  });

  test('returns an empty string for an empty body', () => {
    expect(extractDocExcerpt('')).toBe('');
    expect(extractDocExcerpt('---\ntitle: Only Frontmatter\n---\n')).toBe('');
    expect(extractDocExcerpt('# Heading Only\n')).toBe('');
  });

  test('skips fenced code blocks including hash lines inside them', () => {
    const md = ['```ts', '# not a heading', 'const x = 1;', '```', 'Real prose after code.'].join(
      '\n',
    );
    const excerpt = extractDocExcerpt(md);
    expect(excerpt).toBe('Real prose after code.');
    expect(excerpt).not.toContain('const x');
    expect(excerpt).not.toContain('not a heading');
  });

  test.each([
    ['at the start of a line', '```ts\nconst x = 1;\n```'],
    ['on an indented line', '  ```ts\n  const x = 1;\n  ```'],
    ['in a list item', '- ```ts\n  const x = 1;\n  ```'],
  ])('skips fenced code %s in a broken block, which the page shows as source', (_where, code) => {
    const md = `Opening.\n</Note>\n${code}\n\nReal prose after code.`;
    expect(extractDocExcerpt(md)).toBe('Opening. Real prose after code.');
  });

  test('gathers at most maxLines prose lines', () => {
    const md = 'Line one.\nLine two.\nLine three.\nLine four.\nLine five.';
    const excerpt = extractDocExcerpt(md, { maxLines: 2 });
    expect(excerpt).toBe('Line one. Line two.');
    expect(excerpt).not.toContain('three');
  });

  test('bounds output for a very large single line', () => {
    const huge = 'word '.repeat(100_000);
    const excerpt = extractDocExcerpt(huge, { maxChars: 100 });
    expect.assert(typeof excerpt === 'string');
    expect(excerpt.length).toBeLessThanOrEqual(101);
    expect(excerpt.endsWith('…')).toBe(true);
  });

  test('bounds output for a document with very many lines', () => {
    const md = Array.from({ length: 20_000 }, (_, i) => `Paragraph number ${i}.`).join('\n\n');
    const excerpt = extractDocExcerpt(md, { maxLines: 3, maxChars: 240 });
    expect.assert(typeof excerpt === 'string');
    expect(excerpt.length).toBeLessThanOrEqual(241);
    expect(excerpt).toContain('Paragraph number 0.');
    expect(excerpt).not.toContain('Paragraph number 19999.');
  });

  test.each([
    ['tab-manual', '<Tabs>\n<Tab label="Manual" id="tab-manual">\n\nBy hand.\n\n</Tab>\n</Tabs>'],
    ['tab-manual', '<Tab\n  label={`Manual`}\n  id={"tab-manual"}\n>\n\nBy hand.\n\n</Tab>'],
    ['source:plans', '<MirrorSource name="plans">\n\nMirrored.\n\n</MirrorSource>'],
    ['notes', '<Tabs>\n<Tab label="Notes" id="notes"/>\n</Tabs>'],
    ['source:42', '<MirrorSource name={42}>\n\nMirrored.\n\n</MirrorSource>'],
  ])('a link to the block #%s is not reported as a missing heading', (anchor, block) => {
    const md = `Opening.\n\n## Setup\n\n${block}`;
    expect(extractDocExcerpt(md, { anchor })).toBe('Opening.');
    expect(extractDocExcerpt(`Opening.\n\n\`\`\`mdx\n${block}\n\`\`\``, { anchor })).toEqual({
      missingHeading: anchor,
    });
  });

  test.each([
    ['a sentence', 'launch', 'Set id="launch" before continuing.'],
    ['an example in inline code', 'launch', 'Write `<Tab id="launch">` for it.'],
    ['a Mirror of another page', 'source:banner', '<Mirror src="other.md" name="banner" />'],
  ])('a name in %s is no block that a link can reach', (_where, anchor, line) => {
    expect(extractDocExcerpt(`Opening.\n\n${line}`, { anchor })).toEqual({
      missingHeading: anchor,
    });
  });

  test('an anchor that reaches no heading as it is spelled is missing', () => {
    expect(extractDocExcerpt('## Phase One\n\nBuild.', { anchor: 'Phase%20One' })).toEqual({
      missingHeading: 'Phase%20One',
    });
  });

  test('previews the section named by a GitHub link', () => {
    const md = "Overview.\n\n## What's new?\n\nUpdated.";
    expect(extractDocExcerpt(md, { anchor: 'whats-new' })).toBe("What's new? Updated.");
  });

  test('previews the section named by a GitHub link to a heading that is a reference link', () => {
    const md = '[notes]: ./notes.md\n\nOverview.\n\n## [v2.1][notes]\n\nUpdated.';
    expect(extractDocExcerpt(md, { anchor: 'v21' })).toBe('v2.1 Updated.');
  });

  test('previews the referenced section for an anchor target', () => {
    const md = [
      '# Title',
      '',
      'Intro paragraph.',
      '',
      '## Deployment',
      '',
      'Deploy with the blue-green strategy.',
      '',
      '## Rollback',
      '',
      'Roll back by promoting the previous release.',
    ].join('\n');
    const excerpt = extractDocExcerpt(md, { anchor: 'deployment' });
    expect(excerpt).toContain('Deployment');
    expect(excerpt).toContain('Deploy with the blue-green strategy.');
    expect(excerpt).not.toContain('Roll back');
    expect(excerpt).not.toContain('Intro paragraph.');
  });

  test.each([
    {
      name: 'below a line of inline code in triple backticks',
      lines: ['```trail```', '', '# Summit', '', 'The view from the top.'],
      anchor: 'summit',
    },
    {
      name: 'below a code block in a list and an example that repeats its title',
      lines: [
        '1. ~~~',
        '   sample',
        '   ~~~~',
        '',
        '~~~~',
        '# Summit',
        'Example text.',
        '~~~~',
      ].concat([
        '',
        '# Summit',
        '',
        'First section.',
        '',
        '## Summit',
        '',
        'The view from the top.',
      ]),
      anchor: 'summit-1',
    },
    {
      name: 'far down a long page, below an example that repeats its title',
      lines: Array.from({ length: 500 }, (_, index) => [`Paragraph ${index}.`, ''])
        .flat()
        .concat([
          '```md',
          '# Summit',
          'Example text.',
          '```',
          '',
          '# Summit',
          '',
          'The view from the top.',
        ]),
      anchor: 'summit',
    },
  ])('previews the section of a heading $name', ({ lines, anchor }) => {
    expect(extractDocExcerpt(lines.join('\n'), { anchor })).toBe('Summit The view from the top.');
  });

  test.each([
    ['Rollout\n-------', 'rollout'],
    ['> ## Rollout', 'rollout'],
    ['- ## Rollout', 'rollout'],
    ['   ## Rollout', 'rollout'],
    ['## Rollout ##', 'rollout'],
    ['## Rollout %%ask Ana%%', 'rollout'],
    ['## Rollout %%ask Ana%%', 'rollout-ask-ana'],
  ])('previews the section of the heading written as %j', (heading, anchor) => {
    const md = ['Opening.', heading, 'We ship on Monday.', 'Next\n====', 'Later.'].join('\n\n');
    expect(extractDocExcerpt(md, { anchor })).toBe('Rollout We ship on Monday.');
  });

  test.each(['## 🚀', '> ## 🚀', '- ## 🚀', '🚀\n---'])(
    'ends the section at a heading of only symbols written as %j',
    (symbols) => {
      const md = ['## Rollout', 'We ship on Monday.', symbols, 'Unrelated.'].join('\n\n');
      expect(extractDocExcerpt(md, { anchor: 'rollout' })).toBe('Rollout We ship on Monday.');
    },
  );

  test('skips an underlined title and stops before the next underlined heading', () => {
    const md = 'The team\nhandbook\n========\n\nHow we work.\n\nHiring\n------\n\nHow we hire.';
    expect(extractDocExcerpt(md)).toBe('How we work.');
  });

  test.each([
    '[Rollout](./plan.md)',
    '[1.2.0](https://example.com/compare/1.1...1.2) (2026-01-02)',
    '[Rollout][plan] steps',
    '[Rollout](./plan(v2)/setup.md)',
    '[`rollout`](./plan.md) command',
    'After [[plan|Rollout]] ends',
    'The ![chart](./chart.png) legend',
    'The ![chart][plan] legend',
    'The ![chart](./(draft).png) legend',
    'Write `[[Page]]` or ``![alt](`image.png`)``',
    'Limits[^1]',
    'Q&amp;A',
    'Plan #draft',
    'Owned by <@usr_7km2xp9qa4ls>',
    'Area $x$ now',
    'One<br>two',
    '<u>Under</u>line',
    '**Open&#32;**now',
    '**Open**Knowledge',
  ])('previews the section whose link was copied from the page heading "%s"', (heading) => {
    const md = [
      'Opening.',
      `## ${heading}`,
      'The view from the top.',
      '[plan]: ./plan.md',
      '[^1]: A note.',
    ].join('\n\n');
    const page = headlessEditor({
      content: new MarkdownManager({ extensions: sharedExtensions }).parse(md),
      extensions: sharedExtensions,
    });
    const copied = headingAnchorTargets(page.state.doc)[0]?.id;
    expect(copied).toBeTruthy();

    expect(extractDocExcerpt(md, { anchor: copied })).toContain('The view from the top.');
  });

  test('an anchor two headings answer to previews the one the page jumps to, and a raw Markdown slug still finds its heading', () => {
    const md = [
      '## [Rollout](./plan.md)',
      'Linked section.',
      '## Rollout plan md',
      'Plain section.',
      '## [Teardown](./end.md)',
      'Last section.',
      '## Usage `[sample](./file.md)`',
      'Code section.',
      '## Usage sample',
      'Sample section.',
      '## [Usage sample](./more.md)',
      'Second sample section.',
    ].join('\n\n');

    expect(extractDocExcerpt(md, { anchor: 'rollout-plan-md' })).toContain('Plain section.');
    expect(extractDocExcerpt(md, { anchor: 'teardown-end-md' })).toContain('Last section.');
    expect(extractDocExcerpt(md, { anchor: 'usage-sample' })).toContain('Sample section.');
    expect(extractDocExcerpt(md, { anchor: 'usage-sample-1' })).toContain('Second sample section.');
  });

  test('a link to a slide title previews that slide, not a setting with the same words', () => {
    const deck = [
      '---',
      'slides: true',
      '---',
      '---',
      'layout: center',
      '---',
      '',
      '# Layout Center',
      '',
      'The sun stays in the middle.',
      '',
      '<!-- Pause here -->',
    ].join('\n');

    const slide = 'Layout Center The sun stays in the middle.';
    expect(extractDocExcerpt(deck, { anchor: 'layout-center' })).toBe(slide);
    expect(
      extractDocExcerpt(deck.split('\n').slice(0, -2).join('\n'), { anchor: 'layout-center' }),
    ).toBe(slide);
    expect(extractDocExcerpt(deck)).toBe('The sun stays in the middle.');
  });

  test('stops an anchor section at the next same-level heading but keeps subheadings', () => {
    const md = [
      '## Setup',
      '',
      'Install dependencies.',
      '',
      '### Prerequisites',
      '',
      'You need Node.',
      '',
      '## Teardown',
      '',
      'Remove everything.',
    ].join('\n');
    const excerpt = extractDocExcerpt(md, { anchor: 'setup', maxLines: 5 });
    expect(excerpt).toContain('Install dependencies.');
    expect(excerpt).toContain('You need Node.');
    expect(excerpt).not.toContain('Remove everything.');
  });

  test('reports the unresolved heading instead of quoting the opening paragraph', () => {
    const md = '# Title\n\nHead prose paragraph.\n\n## Real Section\n\nSection body.';
    const excerpt = extractDocExcerpt(md, { anchor: 'nonexistent-anchor' });
    expect(excerpt).toEqual({ missingHeading: 'nonexistent-anchor' });
  });

  test('renders wiki links, images, and list markers as plain text', () => {
    const md = '- See [[guides/install|the install guide]] and ![alt text](./img.png) here.';
    const excerpt = extractDocExcerpt(md);
    expect(excerpt).toContain('the install guide');
    expect(excerpt).toContain('alt text');
    expect(excerpt).not.toContain('[[');
    expect(excerpt).not.toContain('](');
    expect.assert(typeof excerpt === 'string');
    expect(excerpt.startsWith('-')).toBe(false);
  });

  test('previews the first paragraph of a document that opens with an image', () => {
    const md = [
      '# Handbook',
      '',
      '![Team photo at the offsite](./team.png)',
      '',
      'How we work together.',
    ].join('\n');
    expect(extractDocExcerpt(md)).toBe('How we work together.');
  });

  test('skips a line of several images, one of them titled', () => {
    const md = [
      '![Logo](./logo.png) ![Banner](./banner.png "Spring banner")',
      '',
      'How we work together.',
    ].join('\n');
    expect(extractDocExcerpt(md)).toBe('How we work together.');
  });

  test('skips a line that holds only a linked image', () => {
    const md = [
      '[![Build status](https://ci.example/badge.svg)](https://ci.example)',
      '',
      'How we work together.',
    ].join('\n');
    expect(extractDocExcerpt(md)).toBe('How we work together.');
  });

  test('skips an image-only line inside an anchored section', () => {
    const md = [
      '# Handbook',
      '',
      '## Setup',
      '',
      '![Setup diagram](./setup.png)',
      '',
      'Install the CLI.',
    ].join('\n');
    expect(extractDocExcerpt(md, { anchor: 'setup' })).toBe('Setup Install the CLI.');
  });

  test('previews a document made only of images as nothing', () => {
    expect(extractDocExcerpt('![Hero](./hero.png)\n\n![Second](./second.png)\n')).toBe('');
  });

  test('skips thematic breaks between paragraphs', () => {
    const md = 'Alpha paragraph.\n\n---\n\nBravo paragraph.';
    const excerpt = extractDocExcerpt(md, { maxLines: 3 });
    expect(excerpt).toBe('Alpha paragraph. Bravo paragraph.');
    expect(excerpt).not.toContain('---');
  });

  test('preserves snake_case identifiers when stripping emphasis', () => {
    const md = 'The function is named handle_document_read in the server.';
    const excerpt = extractDocExcerpt(md);
    expect(excerpt).toContain('handle_document_read');
  });
});

describe('extractDocExcerpt — truncation keeps characters whole', () => {
  test('an excerpt cut at an emoji drops the whole emoji', () => {
    expect(extractDocExcerpt(`${'a'.repeat(9)}\u{1F600}bbb`, { maxChars: 10 })).toBe(
      `${'a'.repeat(9)}…`,
    );
  });

  test('an excerpt cut at a rare Han character drops the whole character', () => {
    expect(extractDocExcerpt('會議\u{20BB7}記錄', { maxChars: 3 })).toBe('會議…');
  });
});

test('comments do not use up preview lines or introduce section breaks', () => {
  const source =
    '<!-- draft -->\n## Plans\nOne.\n<!--\n## Aside\n-->\nTwo <!-- date --> days.\nThree.';
  expect(extractDocExcerpt(source)).toBe('One. Two days. Three.');
  expect(extractDocExcerpt(source, { anchor: 'plans' })).toBe('Plans One. Two days.');
});

test('private notes stay out of prose while examples in code stay readable', () => {
  const source = '%%\nDo not quote.\n%%\nUse `<!-- example -->` or `%%example%%`. %%aside%%';
  expect(extractDocExcerpt(source)).toBe('Use <!-- example --> or %%example%%.');
});

test('a note can end beyond the excerpt scan limit', () => {
  const source = `%%\n\n${'Draft.\n'.repeat(900)}\n%%\n\nPublished.`;
  expect(extractDocExcerpt(source)).toBe('Published.');
});

test.each([
  ['a %% note', '## Plan %%draft%%\n\nOne.\n\n## Plan\n\nTwo.', 'plan-draft', 'Plan One.'],
  [
    'an HTML comment',
    '## Plan <!-- draft -->\n\nOne.\n\n## Plan\n\nTwo.',
    'plan-draft',
    'Plan One.',
  ],
  [
    'a commented title before it',
    '## Plan %%draft%%\n\nOne.\n\n## Plan\n\nTwo.',
    'plan',
    'Plan Two.',
  ],
  [
    'an outdated copy before it',
    '%%\n\n## Plan\n\nOld.\n\n%%\n\n## Plan\n\nNew.',
    'plan-1',
    'Plan New.',
  ],
  [
    'an outdated copy after it',
    '## Plan\n\nNew.\n\n%%\n\n## Plan\n\nOld.\n\n%%',
    'plan',
    'Plan New.',
  ],
  [
    'a hidden copy below two visible ones',
    '## Plan\n\nOne.\n\n## Plan\n\nTwo.\n\n%%\n\n## Plan\n\nOld.\n\n%%',
    'plan-1',
    'Plan Two.',
  ],
  [
    'a hidden copy between two visible ones',
    '## Plan\n\nOne.\n\n%%\n\n## Plan\n\nOld.\n\n%%\n\n## Plan\n\nTwo.',
    'plan',
    'Plan One.',
  ],
  [
    'a number for a title and hidden copies around it',
    '%%\n\n## 2026\n\nOld.\n\n%%\n\n1. ## 2026\n\n   One.\n\n## 2026\n\nTwo.\n\n%%\n\n## 2026\n\nOlder.\n\n%%',
    '2026-2',
    '2026 Two.',
  ],
  [
    'a place in a numbered list',
    '1. ## Plan\n\n   One.\n\n## Plan\n\nTwo. %%draft%%',
    'plan',
    'Plan One.',
  ],
])('a link to a heading with %s previews the section it opens', (_, md, anchor, excerpt) => {
  const page = headlessEditor({
    content: new MarkdownManager({ extensions: sharedExtensions }).parse(md),
    extensions: sharedExtensions,
  });
  expect(headingAnchorTargets(page.state.doc).map(({ id }) => id)).toContain(anchor);
  expect(extractDocExcerpt(md, { anchor })).toBe(excerpt);
});

test('a heading hidden in a note has no excerpt and keeps its place among duplicates', () => {
  const md = 'Opening.\n\n%%\n\n## Aside\n\nNot shown.\n\n%%\n\n## Plan\n\nTwo.';
  expect(extractDocExcerpt(md, { anchor: 'aside' })).toBe('');
  const sameTitleBelow = 'Opening.\n%%\n## Plan\n%%\n\n## Plan\n\nTwo.';
  expect(extractDocExcerpt(sameTitleBelow, { anchor: 'plan' })).toBe('');
  expect(extractDocExcerpt(sameTitleBelow, { anchor: 'plan-1' })).toBe('Plan Two.');
});

test('a divider below an opening comment stays a divider', () => {
  const page = '<!-- Draft -->\n---\nOpening.\n\n---\n\nLater.';
  expect(extractDocExcerpt(page)).toBe('Opening. Later.');
  expect(extractDocExcerpt(`---\ntitle: Plan\n---\n${page}`)).toBe('Opening. Later.');
});

test('shows same-page heading labels in the excerpt', () => {
  expect(extractDocExcerpt('See [[#Early trains]] and [[#Last train|returns]].')).toBe(
    'See Early trains and returns.',
  );
});
