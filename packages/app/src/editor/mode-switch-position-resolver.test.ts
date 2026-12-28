import { MarkdownManager, sharedExtensions, stripFrontmatter } from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { Fragment, type Node as PmNode } from '@tiptap/pm/model';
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
