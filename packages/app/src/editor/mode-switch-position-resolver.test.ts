import { MarkdownManager, sharedExtensions, stripFrontmatter } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { Fragment, type Node as PmNode, Slice } from '@tiptap/pm/model';
import { commonmark } from 'commonmark.json';
import { expect, test } from 'vitest';
import { blockRangeToPositions, comparableChildCount, computeSourceBlocks } from './block-spans.ts';
import { type BlockAnchor, createApproxResolver } from './mode-switch-position-resolver.ts';

const md = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);
const resolver = createApproxResolver(md);

function present<T>(value: T | null | undefined): T {
  if (value == null) throw new Error('expected a value, got null/undefined');
  return value;
}

function docOf(source: string): PmNode {
  return schema.nodeFromJSON(md.parse(stripFrontmatter(source).body));
}

function startOfBlock(doc: PmNode, index: number): number {
  return present(blockRangeToPositions(doc, index, index + 1)).from;
}

function landInSource(source: string, doc: PmNode, blockIndex: number): number {
  const anchor = present(resolver.captureFromWysiwyg(doc, startOfBlock(doc, blockIndex) + 1));
  return present(resolver.resolveInSource(anchor, { source, doc })).blockStart;
}

function landInWysiwyg(source: string, doc: PmNode, offset: number): number {
  const anchor = present(resolver.captureFromSource(source, offset));
  return present(resolver.resolveInWysiwyg(anchor, { source, doc })).blockStart;
}

test('a page whose Markdown cannot be read has no place to keep and breaks nothing', () => {
  const invalid = 'Intro paragraph.\n\n<Foo>hi</Bar>\n\nMismatched JSX tag above.';
  const doc = docOf('Intro paragraph.\n\nSecond.');
  const anchor = present(resolver.captureFromWysiwyg(doc, 1));

  expect(resolver.captureFromSource(invalid, 0)).toBeNull();
  expect(resolver.resolveInSource(anchor, { source: invalid, doc })).toBeNull();
  expect(resolver.resolveInWysiwyg(anchor, { source: invalid, doc })?.blockStart).toBe(0);
});

test.each<{ kept: string; anchor: Partial<BlockAnchor>; grade: string; lands: string }>([
  { kept: 'the same words', anchor: {}, grade: 'exact', lands: 'target' },
  {
    kept: 'other words in a paragraph',
    anchor: { content: 'gone' },
    grade: 'same-type-ordinal',
    lands: 'the target',
  },
  {
    kept: 'other words in a list',
    anchor: { content: 'gone', kind: 'list' },
    grade: 'ordinal',
    lands: 'the target',
  },
  {
    kept: 'a block past the end',
    anchor: { content: 'gone', blockIndex: 9 },
    grade: 'clamped',
    lands: 'the target',
  },
])('a place kept with $kept is graded $grade and lands at "$lands"', ({ anchor, grade, lands }) => {
  const source = '# A\n\nthe target paragraph';
  const kept: BlockAnchor = {
    space: 'wysiwyg',
    blockIndex: 1,
    kind: 'paragraph',
    content: 'the target paragraph',
    selectionInBlock: 4,
    ...anchor,
  };

  expect(resolver.resolveInSource(kept, { source, doc: docOf(source) })).toMatchObject({
    blockStart: source.indexOf('the target'),
    point: source.indexOf(lands),
    confidence: grade,
  });
});

test('editors that count different blocks never claim an exact place', () => {
  const source = 'para zero\n\npara one\n\npara two';
  const doc = docOf('para zero\n\npara one');
  const anchor = present(resolver.captureFromSource(source, source.indexOf('para one')));

  expect(resolver.resolveInSource(anchor, { source, doc })?.confidence).toBe('ordinal');
});

function withoutSplitParagraph(markdown: string): PmNode {
  const parsed = docOf(markdown);
  return parsed.copy(
    Fragment.fromArray(parsed.children.filter((child) => child.textContent !== 'split')),
  );
}

const EXTRAS = [
  ['a wiki link', 'see [[Other Page]]'],
  ['a tag', 'tagged #topic here'],
  ['inline math', 'energy $E=mc^2$ here'],
  ['a link definition', 'see [a]\n\n[a]: http://x.com'],
] as const;

test.each([
  { page: 'nothing else', source: '- a\n\n- b\n\nX\n\nY\n', index: 2 },
  { page: 'no text in the second list', source: '- a\n\n- ![](pic.png)\n\nX\n\nY\n', index: 2 },
  ...EXTRAS.flatMap(([name, extra]) => [
    { page: `${name} after`, source: `- a\n\n- b\n\nX\n\n${extra}\n`, index: 2 },
    {
      page: `${name} before`,
      source: `${extra}\n\n- a\n\n- b\n\nX\n`,
      index: 2 + extra.split('\n\n').length,
    },
  ]),
  { page: 'the same block twice', source: '- a\n\n- b\n\nX\n\nP\n\nX\n', index: 4 },
])(
  'past two lists that Markdown spells as one, with $page, a block is found from either editor',
  ({ source, index }) => {
    const doc = withoutSplitParagraph(source.replace('- a\n\n', '- a\n\nsplit\n\n'));
    const offset = source.lastIndexOf('X');
    expect(doc.child(index).textContent).toBe('X');
    expect(doc.childCount).toBe(computeSourceBlocks(source, md).blocks.length + 1);

    expect(landInSource(source, doc, index)).toBe(offset);
    expect(landInWysiwyg(source, doc, offset)).toBe(startOfBlock(doc, index));

    const kept = present(resolver.captureFromSource(source, offset));
    expect(resolver.resolveInSource(kept, { source, doc })?.blockStart).toBe(offset);
    const seen = present(resolver.captureFromWysiwyg(doc, startOfBlock(doc, index) + 1));
    expect(resolver.resolveInWysiwyg(seen, { source, doc })?.blockStart).toBe(
      startOfBlock(doc, index),
    );
  },
);

test.each(['- a\n\n- b\n\nX\n', '- a\n\n- ![](pic.png)\n'])(
  'both of two lists that Markdown spells as one lead to it, and it leads to the first (%j)',
  (source) => {
    const doc = withoutSplitParagraph(source.replace('- a\n\n', '- a\n\nsplit\n\n'));

    expect(landInSource(source, doc, 0)).toBe(0);
    expect(landInSource(source, doc, 1)).toBe(0);
    expect(landInWysiwyg(source, doc, source.lastIndexOf('- '))).toBe(startOfBlock(doc, 0));
  },
);

test.each([
  { page: 'one blank line at the end', source: '# A\n\nbody\n\n## Tail\n\n', blocks: 4 },
  { page: 'two at the end', source: '# A\n\nbody\n\n\n', blocks: 4 },
  { page: 'two at the top', source: '\n\n# A\n\nbody\n', blocks: 4 },
  { page: 'three at the top', source: '\n\n\n# A\n\nbody\n', blocks: 5 },
  { page: 'nothing', source: '', blocks: 0 },
  { page: 'blank lines only', source: '\n\n\n', blocks: 0 },
])('both editors count $blocks blocks on a page with $page', ({ source, blocks }) => {
  expect(comparableChildCount(docOf(source))).toBe(blocks);
  expect(computeSourceBlocks(source, md).blocks).toHaveLength(blocks);
});

test.each([
  {
    page: 'a link in another cell',
    source: '| A | B |\n| - | - |\n| [[Fees]] | 840 |',
    caret: '840',
  },
  { page: 'a named link', source: 'See [[Pier|Dock]] near home.', caret: 'near' },
  { page: 'a formula in a list', source: '- First\n- $x$ plus one', caret: 'plus' },
  { page: 'a tag in a heading', source: '# Morning #trip notes', caret: 'notes' },
  { page: 'a picture in a quote', source: '> [[Map]] ![map](map.png) here', caret: 'here' },
  {
    page: 'a footnote and an entity',
    source: '[[Plan]][^1] &amp; 😀 next\n\n[^1]: End',
    caret: 'next',
  },
  { page: 'letters just before a link', source: 'go[[Home]]now', caret: 'go' },
  { page: 'letters just after a link', source: 'go[[Home]]now', caret: 'now' },
  { page: 'a mention of a person', source: 'Ask <@usr_7km2xp9qa4ls> about fees', caret: 'about' },
  {
    page: 'an embedded picture in another cell',
    source: '| A | B |\n| - | - |\n| ![[map.png\\|300]] | 840 |',
    caret: '840',
  },
  {
    page: 'a divider between the lines of a quote',
    source: '> alpha\n>\n> ---\n>\n> beta target',
    caret: 'target',
  },
  { page: 'an embedded note in a line', source: 'See ![[Map]] near home', caret: 'near' },
  {
    page: 'a line break in another cell',
    source: '| Offer | Notes |\n| --- | --- |\n| 1200 | Reply Jan 22\t9am<br />or 3pm |',
    caret: '1200',
  },
  {
    page: 'a line break before the caret in a cell',
    source: '| Offer | Notes |\n| --- | --- |\n| 1200 | Reply by 9am<br>or 3pm |',
    caret: '3pm',
  },
  { page: 'a picture by reference', source: 'A ![map][m] here\n\n[m]: map.png', caret: 'here' },
  { page: 'a plain paragraph', source: '# A\n\nthe target paragraph', caret: 'target' },
  {
    page: 'marks before the caret',
    source: 'A **bold** and [linked](https://example.com) sentence.',
    caret: 'ked]',
  },
  { page: 'the caret inside a mark', source: 'A **bold** sentence.', caret: 'ld**' },
  { page: 'code', source: '```ts\nconst answer = 42;\n```', caret: 'wer' },
  { page: 'properties', source: '---\ntitle: T\n---\n\nIntro\n\nAnother line\n', caret: 'line' },
  { page: 'a byte-order mark', source: '\uFEFFIntro\n\nAnother line\n', caret: 'line' },
  {
    page: 'a byte-order mark, properties and Windows line endings',
    source: '\uFEFF---\r\ntitle: T\r\n---\r\n\r\nIntro\r\n\r\nAnother line\r\n',
    caret: 'line',
  },
])(
  'on a page with $page, the caret stays at the same character there and back',
  ({ source, caret }) => {
    const doc = docOf(source);
    const offset = source.indexOf(caret);
    const letters = caret.replace(/\W/g, '');

    const kept = present(resolver.captureFromSource(source, offset));
    const there = present(resolver.resolveInWysiwyg(kept, { source, doc }));
    expect(there.confidence).toBe('exact');
    expect(doc.textBetween(there.point, there.point + letters.length)).toBe(letters);

    const seen = present(resolver.captureFromWysiwyg(doc, there.point));
    expect(resolver.resolveInSource(seen, { source, doc })).toMatchObject({
      point: offset,
      confidence: 'exact',
    });
  },
);

test.each([
  { page: 'a line', source: 'See [[Home]]', object: '[[Home]]' },
  { page: 'a line with a mark around it', source: 'See **[[Home]]**', object: '[[Home]]' },
  { page: 'a list item', source: '- see [[Home]]\n- next', object: '[[Home]]' },
  {
    page: 'a table cell',
    source: '| A | B |\n| - | - |\n| [[Fees]] | 840 |',
    object: '[[Fees]]',
  },
  { page: 'a heading', source: '# Morning #trip\n\nnotes', object: '#trip' },
  { page: 'a quote', source: '> see ![map](map.png)', object: '![map](map.png)' },
])(
  'the caret in front of or behind what ends $page is on the same side in the Markdown',
  ({ source, object }) => {
    const doc = docOf(source);
    let place = -1;
    doc.descendants((node, pos) => {
      if (node.isInline && node.isAtom && !node.isText) place = pos;
    });
    const inMarkdown = (pos: number) => {
      const kept = present(resolver.captureFromWysiwyg(doc, pos));
      return present(resolver.resolveInSource(kept, { source, doc })).point;
    };

    expect(inMarkdown(place)).toBe(source.indexOf(object));
    expect(inMarkdown(place + 1)).toBe(source.indexOf(object) + object.length);
  },
);

test.each([
  { page: 'a line that ends in a link', saved: 'See [Home](home.md)', line: 'See' },
  { page: 'the second line of a paragraph', saved: 'Call owner\nBook van', line: 'Book' },
  { page: 'the last item of a list', saved: '- Call owner\n- Book van', line: '- Book' },
  { page: 'an item below a page link', saved: '- [[Home]]\n- Book van', line: '- Book' },
  {
    page: 'the last cell of a table',
    saved: '| A | B |\n| - | - |\n| 840 | [[Fees]] |',
    line: '[[Fees]]',
  },
  {
    page: 'a heading below properties',
    saved: '---\ntitle: T\n---\n\nIntro\n\n## Move [out](a.md)\n',
    line: '## Move',
  },
])(
  'a blank that is only at the end of $page so far leads to the start of that line or cell',
  ({ saved, line }) => {
    const doc = docOf(saved);
    let end = -1;
    doc.descendants((node, pos) => {
      if (node.isTextblock) end = pos + node.nodeSize - 1;
    });
    const typed = doc.replace(end, end, new Slice(Fragment.from(schema.text(' ')), 0, 0));

    const kept = present(resolver.captureFromWysiwyg(typed, end + 1));
    expect(resolver.resolveInSource(kept, { source: saved, doc: typed })?.point).toBe(
      saved.indexOf(line),
    );
  },
);

test.each([
  { last: 'a page link', cell: '[[Fees]]' },
  { last: 'words behind a picture', cell: '![](pic.png) note' },
])(
  'a blank typed behind $last in the last cell leaves the way to the price beside it exact, there and back',
  ({ cell }) => {
    const saved = `| A | B |\n| - | - |\n| 840 | ${cell} |`;
    const doc = docOf(saved);
    let price = -1;
    let end = -1;
    doc.descendants((node, pos) => {
      if (node.text === '840') price = pos;
      if (node.isTextblock) end = pos + node.nodeSize - 1;
    });
    const typed = doc.replace(end, end, new Slice(Fragment.from(schema.text(' ')), 0, 0));

    const kept = present(resolver.captureFromWysiwyg(typed, price));
    expect(resolver.resolveInSource(kept, { source: saved, doc: typed })).toMatchObject({
      point: saved.indexOf('840'),
      confidence: 'exact',
    });
    const back = present(resolver.captureFromSource(saved, saved.indexOf('840')));
    expect(resolver.resolveInWysiwyg(back, { source: saved, doc: typed })).toMatchObject({
      point: price,
      confidence: 'exact',
    });
  },
);

test.each([
  { entry: 'an item between others', marked: '- First\n- ‸\n- Last' },
  { entry: 'an item below a page link', marked: '1. [[Home]]\n2. ‸\n3. Last' },
  { entry: 'the last item', marked: '1. [[Home]]\n2. ‸' },
  { entry: 'an item with no blank behind its sign', marked: '- First\n-‸\n- Last' },
  { entry: 'a to-do', marked: '- [ ] First\n- [ ] ‸\n- [x] Last' },
  { entry: 'an item in a quote with Windows line endings', marked: '> - ‸\r\n> - Last\r\n' },
  { entry: 'the words of an item above its list', marked: '- [[Home]]\n- ‸\n  - child' },
  { entry: 'the words of an item beside its list', marked: '- [[Home]]\n- ‸- child' },
  {
    entry: 'the words of an item beside its code',
    marked: '- [[Home]]\n- ‸~~~\n  foo\n  ~~~',
  },
  { entry: 'code in an item', marked: '- [[Home]]\n  ~~~\n‸\n  ~~~' },
  { entry: 'code without a line', marked: 'Start\n\n```‸\n```\n\nEnd' },
  { entry: 'a heading', marked: 'Start\n\n## ‸\n\nEnd' },
  { entry: 'a heading with signs behind it', marked: 'Start\n\n## ‸ ###\n\nEnd' },
  { entry: 'a cell in the middle', marked: '| A | B | C |\n| - | - | - |\n| Rent |‸ | 840 |' },
  {
    entry: 'the last cell of a row',
    marked: '| A | B |\n| - | - |\n| [[Fees]] |‸ |\n| Rent | 840 |',
  },
  { entry: 'a cell in a quote', marked: '> | A | B |\n> | - | - |\n> |‸ | 840 |' },
  {
    entry: 'a cell in the middle of a quoted table',
    marked: '> | A | B | C |\n> | - | - | - |\n> | Rent |‸ | 840 |',
  },
  { entry: 'a cell behind a byte-order mark', marked: '\uFEFF| A |‸ | C |\n| - | - | - |' },
])('the caret in $entry that is empty stands inside it in the Markdown', ({ marked }) => {
  const saved = marked.replace('‸', '');
  const doc = docOf(saved);
  let entry = -1;
  let end = -1;
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return;
    if (node.content.size === 0) entry = pos + 1;
    end = pos + node.nodeSize - 1;
  });
  const withBlank = (at: number) =>
    doc.replace(at, at, new Slice(Fragment.from(schema.text(' ')), 0, 0));
  const lands = (page: PmNode, at: number) => {
    const kept = present(resolver.captureFromWysiwyg(page, at));
    return resolver.resolveInSource(kept, { source: saved, doc: page })?.point;
  };

  const inside = marked.indexOf('‸');
  expect({
    'nothing typed': lands(doc, entry),
    'a blank typed at the end of the block': lands(withBlank(end), entry),
    'in front of a blank typed there': lands(withBlank(entry), entry),
    'behind a blank typed there': lands(withBlank(entry), entry + 1),
  }).toEqual({
    'nothing typed': inside,
    'a blank typed at the end of the block': inside,
    'in front of a blank typed there': inside,
    'behind a blank typed there': inside,
  });
});

test.each([
  { where: 'a line of code', source: '```\n   \n```' },
  { where: 'code in a cell', source: '| A |\n| - |\n| `   ` |' },
])('blanks that $where already holds keep the caret between them', ({ source }) => {
  const doc = docOf(source);
  let blanks = -1;
  doc.descendants((node, pos) => {
    if (node.text === '   ') blanks = pos;
  });

  const kept = present(resolver.captureFromWysiwyg(doc, blanks + 2));
  expect(resolver.resolveInSource(kept, { source, doc })?.point).toBe(source.indexOf('   ') + 2);
});

test('blanks inside a line that the Markdown does not have yet never put the caret behind the next word', () => {
  const saved = 'A B';
  const typed = docOf(saved).replace(2, 2, new Slice(Fragment.from(schema.text('  ')), 0, 0));

  const kept = present(resolver.captureFromWysiwyg(typed, 5));
  expect(resolver.resolveInSource(kept, { source: saved, doc: typed })?.point).toBeLessThan(
    saved.length,
  );
});

test('a caret inside what the page shows as one thing leads to that thing', () => {
  const source = '- one\n- two\n- three ![pic](b.png) end';
  const doc = docOf(source);

  const kept = present(resolver.captureFromSource(source, source.indexOf('pic')));
  const { point, confidence } = present(resolver.resolveInWysiwyg(kept, { source, doc }));
  expect(confidence).toBe('exact');
  expect(doc.nodeAt(point)?.type.name).toBe('image');
});

function wordLines(source: string): [string, number][] {
  const doc = docOf(source);
  const lines: [string, number][] = [];
  doc.descendants((node, pos) => {
    if (!node.isText) return;
    for (const word of node.text?.matchAll(/[a-z]+/gi) ?? []) {
      const anchor = present(resolver.captureFromWysiwyg(doc, pos + word.index));
      const { point } = present(resolver.resolveInSource(anchor, { source, doc }));
      lines.push([word[0], source.slice(0, point).split('\n').length]);
    }
  });
  return lines;
}

test.each([
  {
    name: 'a break written as <br> inside a line',
    item: 'first<br />target\n  next',
    lines: { first: 2, target: 2, next: 3 },
  },
  {
    name: 'a break written as <br> at the end of a line',
    item: 'first<br>\n  next',
    lines: { first: 2, next: 3 },
  },
  {
    name: 'a break written with a backslash or with spaces',
    item: 'first\\\n  next  \n  last',
    lines: { first: 2, next: 3, last: 4 },
  },
  {
    name: 'an item that starts with code',
    item: '```\n  code\n  more\n  ```\n\n  after',
    lines: { code: 3, more: 4, after: 7 },
  },
  {
    name: 'an item that starts with another list',
    item: '- deep\n  - deeper\n\n  after',
    lines: { deep: 2, deeper: 3, after: 5 },
  },
])('beside a wiki link, $name keeps each word on its line', ({ item, lines }) => {
  expect(Object.fromEntries(wordLines(`- [[North]]\n- ${item}`))).toEqual(lines);
});

test('each word leads to its own Markdown line across items, cells and paragraphs', () => {
  const source = [
    '# Notes',
    '',
    '- [[Weather]] and $x$',
    '- Repeat',
    '  - Repeat',
    '    wrapped\\_text',
    '',
    '| Day | Notes |',
    '| --- | --- |',
    '| [[Monday]] | $y$ |',
    '| Tuesday | Repeat <Badge>ready</Badge> |',
    '',
    '> Start',
    '>',
    '> Repeat',
    '> wrapped',
    '',
    '> [!NOTE]',
    '> Hidden %%draft%% [[Other]]',
    '>',
    '> Repeat',
    '',
    '<Card>',
    '',
    'First <!-- aside -->',
    '',
    'Repeat',
    '',
    '</Card>',
    '',
    '- [[Example]]',
    '  ```',
    '  code',
    '  Repeat',
    '  ```',
  ].join('\n');
  expect(wordLines(source)).toEqual([
    ['Notes', 1],
    ['and', 3],
    ['Repeat', 4],
    ['Repeat', 5],
    ['wrapped', 6],
    ['text', 6],
    ['Day', 8],
    ['Notes', 8],
    ['Tuesday', 11],
    ['Repeat', 11],
    ['Badge', 11],
    ['ready', 11],
    ['Badge', 11],
    ['Start', 13],
    ['Repeat', 15],
    ['wrapped', 16],
    ['Hidden', 19],
    ['draft', 19],
    ['Repeat', 21],
    ['First', 25],
    ['aside', 25],
    ['Repeat', 27],
    ['code', 33],
    ['Repeat', 34],
  ]);
});

test('one switch reads the page once, and a page that changed is read again', () => {
  let parses = 0;
  const counting = Object.create(md) as MarkdownManager;
  counting.parseToEditorMdast = (input: string) => {
    parses += 1;
    return md.parseToEditorMdast(input);
  };
  const counted = createApproxResolver(counting);
  const before = '# A\n\nfirst';
  const after = '# A\n\nfirst\n\n## B\n\nsecond';

  const anchor = present(counted.captureFromSource(before, 0));
  counted.resolveInSource(anchor, { source: before, doc: docOf(before) });
  counted.resolveInWysiwyg(anchor, { source: before, doc: docOf(before) });
  expect(parses).toBe(1);

  expect(counted.captureFromSource(after, after.indexOf('second'))?.content).toBe('second');
  expect(parses).toBe(2);
});

test.each([
  '# A\n\nfirst\n\n## B\n\nsecond',
  '- one\n- two\n\nafter list',
  'intro\n\n```js\ncode()\n```\n\noutro',
])('every block of %j is found from either editor', (source) => {
  const doc = docOf(source);
  for (let index = 0; index < doc.childCount; index += 1) {
    const offset = landInSource(source, doc, index);
    expect(resolver.captureFromSource(source, offset)?.blockIndex).toBe(index);
    expect(landInWysiwyg(source, doc, offset)).toBe(startOfBlock(doc, index));
  }
});

test('on every CommonMark example both editors count the same blocks, and every line leads back to its own', () => {
  let examples = 0;
  const lost: string[] = [];
  for (const { markdown, section } of commonmark) {
    let doc: PmNode;
    let blocks: ReturnType<typeof computeSourceBlocks>['blocks'];
    try {
      doc = docOf(markdown);
      blocks = computeSourceBlocks(markdown, md).blocks;
    } catch {
      continue;
    }
    examples += 1;
    if (comparableChildCount(doc) !== blocks.length)
      lost.push(`${section}: ${JSON.stringify(markdown)}`);
    const startsApart = new Set(blocks.map(({ start }) => start)).size === blocks.length;
    if (!startsApart) continue;
    let offset = 0;
    for (const line of markdown.split('\n')) {
      const kept = resolver.captureFromSource(markdown, offset);
      const landed = kept && resolver.resolveInSource(kept, { source: markdown, doc });
      const again = landed && resolver.captureFromSource(markdown, landed.blockStart);
      if (
        landed?.confidence !== (kept ? 'exact' : undefined) ||
        again?.blockIndex !== kept?.blockIndex
      ) {
        lost.push(`${section} at ${offset}: ${JSON.stringify(markdown)}`);
      }
      offset += line.length + 1;
    }
  }
  expect(examples).toBeGreaterThan(200);
  expect(lost).toEqual([]);
});
