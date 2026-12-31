import { authoredTextOf, MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import type { JSONContent } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { blockTextsOf } from './escaped-text-readback.ts';
import {
  computeMapDrivenBodySplice,
  createEditorMdastMemo,
  type ParsedEditorBody,
  readEditorBlocks,
  reparseEditorMdast,
} from './map-driven-splice.ts';
import { createCountingManager } from './parse-counting.test-helper.ts';
import { createPrintedTextReader } from './printed-text.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

function parsed(body: string): ParsedEditorBody {
  return { body, children: mdManager.parseToEditorMdast(body).children };
}

function fullParse(body: string): string {
  return JSON.stringify(mdManager.parseToEditorMdast(body).children);
}

function fullParseOrNull(body: string): string | null {
  try {
    return fullParse(body);
  } catch {
    return null;
  }
}

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CORPUS: ReadonlyArray<readonly [string, string]> = [
  [
    'prose',
    Array.from(
      { length: 40 },
      (_, i) => `Paragraph ${i} has *some* **inline** \`code\` text.`,
    ).join('\n\n'),
  ],
  [
    'standup',
    Array.from(
      { length: 12 },
      (_, i) =>
        `## Day ${i}\n\n- shipped item ${i}\n- reviewed [PR ${i}](https://example.com/${i})\n  - nested follow-up\n- blocked on #tag-${i}\n\n1. first\n2. second\n\n> quote ${i}\n> continues`,
    ).join('\n\n'),
  ],
  [
    'mixed',
    [
      '# Title',
      'Setext heading\n==============',
      'Intro paragraph with a [[Wiki Link]] and @mention and ==highlight== text.',
      '```ts\nconst a = 1;\n\nconst b = 2;\n```',
      '| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |',
      '> [!NOTE]\n> A callout body.',
      '- [ ] open task\n- [x] done task',
      '$$\nx^2 + y^2\n$$',
      '    indented code\n    more code',
      '---',
      'Escapes \\* and \\_ and &amp; entity.',
      'A paragraph\nwith a soft break\nand another.',
      '* star list\n* second',
      '+ plus list',
      'Last paragraph.',
    ].join('\n\n'),
  ],
  ['blank-runs', 'one\n\n\n\ntwo\n\nthree\n\n\n\n\nfour\n\nfive\n'],
  ['edges', '\n\n\nlead\n\nmiddle\n\ntail\n\n\n'],
  ['loose-list', '- one\n\n- two\n\n- three\n\npara\n\n1) a\n\n2) b\n'],
  [
    'nested',
    Array.from(
      { length: 6 },
      (_, i) =>
        `- level one ${i}\n  - level two\n    - level three\n\n  continuation ${i}\n\n> - quoted list\n>   more\n\n| h${i} | x |\n| --- | :-: |\n| c | d |\n\nPlain ${i}\nsoft line`,
    ).join('\n\n'),
  ],
];

const lines = (count: number, line: (i: number) => string, joiner = '\n') =>
  Array.from({ length: count }, (_, i) => line(i)).join(joiner);

const LONG_BLOCK_CORPUS: ReadonlyArray<readonly [string, string]> = [
  [
    'long-list',
    `# Title\n\n${lines(24, (i) => `- item ${i} of **x** with a [link](p-${i}.md)`)}\n`,
  ],
  ['long-list-mid', `Before\n\n${lines(24, (i) => `* item ${i} ==x==`)}\n\nAfter\n\nMore`],
  ['long-tasks', `${lines(24, (i) => `- [${i % 3 ? ' ' : 'x'}] task ${i}`)}\n\n## End`],
  ['long-loose-list', `Intro\n\n${lines(16, (i) => `- item ${i}`, '\n\n')}\n\ntail`],
  [
    'long-half-loose-list',
    `${lines(12, (i) => `- item ${i}`)}\n\n${lines(12, (i) => `- after ${i}`)}\n\ntail`,
  ],
  [
    'long-ordered',
    `## Steps\n\n${lines(20, (i) => `${i + 1}. step ${i}`)}\n\n${lines(12, (i) => `1) again ${i}`)}`,
  ],
  [
    'long-nested-list',
    `# T\n\n${lines(32, (i) => `${'  '.repeat(i % 4)}- item ${i} \`code\``)}\n\npara\n\n${lines(12, (i) => `1. a ${i}\n\n   second ${i}\n   - in`)}`,
  ],
  [
    'long-odd-list',
    `para\n\n${lines(20, (i) => [`- a ${i}`, ` - b ${i}`, `-   c\n\n        code ${i}`, '-', `- \`\`\`\n  x ${i}\n  \`\`\``, `- > q\nlazy ${i}`][i % 6] ?? '')}\n\n\n\nend`,
  ],
  [
    'long-table',
    `# T\n\n| a | b |\n| --- | :-: |\n${lines(24, (i) => `| row ${i} | **b** \`c|${i}\` |`)}\n\nafter`,
  ],
  [
    'long-breaks',
    `Intro<br>line\n\n| a | b |\n| --- | --- |\n${lines(20, (i) => `| row ${i}${i % 4 ? '' : '<br />two'} | x<br>y |`)}\n\nBetween\n\n${lines(20, (i) => `- item ${i}${i % 5 ? '' : ' <br/> more'}`)}\n\nEnd <br />`,
  ],
  [
    'long-odd-table',
    `| a | b |\n|---|---|\n${lines(20, (i) => [`| ${i} | x |`, `|${i}|  y  |`, `| ${i} |`, `| ${i} | \\| | z |`][i % 4] ?? '')}\n\n| c |\n| - |\n${lines(10, (i) => `| ${i} |`)}\n`,
  ],
  [
    'long-bare-table',
    `a | b\n--- | ---\n${lines(16, (i) => `${i} | x`)}\n\n${lines(10, (i) => `- last ${i}`)}`,
  ],
];

const MDX_CORPUS: ReadonlyArray<readonly [string, string]> = [
  [
    'mdx-components',
    Array.from(
      { length: 4 },
      (_, i) =>
        `# Guide ${i}\n\nIntro with a < b comparison and x <= y.\n\n<Callout type="note">\n\nCallout body ${i}.\n\n</Callout>\n\nParagraph with {expression} inline.\n\n<Badge label="new" />\n\n<details>\n<summary>More</summary>\n\nHidden body ${i}.\n\n</details>\n\nClosing paragraph <span>inline html</span> here.\n\n<https://autolink.example/${i}>\n\n<div align="center">\n\ncentered ${i}\n\n</div>\n\nPlain prose ${i} after the components.\n\nAnother plain paragraph ${i}.`,
    ).join('\n\n'),
  ],
  [
    'jsx-blocks',
    Array.from(
      { length: 8 },
      (_, i) =>
        `<Section id="s${i}">\n\nInner paragraph ${i}.\n\n- inner list\n\n</Section>\n\nOuter paragraph ${i} between sections.\n\n<Note>inline note ${i}</Note>`,
    ).join('\n\n'),
  ],
  [
    'angle-prose',
    Array.from(
      { length: 30 },
      (_, i) => `Paragraph ${i}: when a < b the fox jumps; x <= y and 3 > 2 with https://x.y/${i}.`,
    ).join('\n\n'),
  ],
];

const COMMENT_CORPUS: ReadonlyArray<readonly [string, string]> = [
  [
    'comment-notes',
    Array.from(
      { length: 10 },
      (_, i) =>
        `## Note ${i}\n\nProse ${i} with a %%hidden inline%% remark and <!-- an aside --> too.\n\n%%\nprivate thought ${i}\n%%\n\n- item ${i}\n- item two\n\n<!-- todo ${i} -->\n\n%%\n\nmulti ${i}\n\nparagraph comment\n\n%%\n\n%% one-line comment ${i} %%\n\n<!--\nhtml block\ncomment ${i}\n-->\n\nTrailing paragraph ${i}.`,
    ).join('\n\n'),
  ],
  [
    'comment-lists',
    Array.from(
      { length: 10 },
      (_, i) =>
        `## Note ${i}\n\nProse ${i}.\n\n%%\n- private ${i}\n- thought\n%%\n\n- item ${i}\n- item two\n\n%%\n> quoted ${i}\n%%\nText right below ${i}.\n\n%%\n| a | b |\n| - | - |\n| c | d |\n%%\n\nTrailing paragraph ${i}.`,
    ).join('\n\n'),
  ],
  [
    'comment-blank-runs',
    '%%\nlead comment\n%%\n\n\n\nafter lead\n\n<!-- note -->\n\n\n\n\nmiddle\n\n\n\n%% inline block %%\n\nbetween\n\n%%\n\nfenced\n\n%%\n\n\n\ntail\n\n<!-- last -->\n',
  ],
];

const ALPHABET = [
  'a',
  'Z',
  ' ',
  '\n',
  '\n\n',
  '#',
  '# ',
  '>',
  '> ',
  '-',
  '- ',
  '*',
  '_',
  '`',
  '```',
  '~~~',
  '|',
  '=',
  '===',
  '---',
  '1. ',
  '2) ',
  '$$',
  '\\',
  '[',
  ']',
  '(',
  ')',
  '!',
  '<',
  '>',
  '{',
  '}',
  '&',
  ':',
  '    ',
  '\t',
  '[ ] ',
  '==',
  '@',
  '[[',
  ']]',
];

const MDX_ALPHABET = [
  ...ALPHABET,
  '<Foo>',
  '</Foo>',
  '<Foo />',
  '<details>',
  '</details>',
  '<!--',
  '-->',
  '%%',
  '{x}',
  '< ',
  '<br>',
  '<div align="center">',
  '</div>',
];

const COMMENT_ALPHABET = [...ALPHABET, '%%', '%% ', ' %%', '<!--', '-->', '<!-- ', ' -->'];

function randomEdit(
  text: string,
  next: () => number,
  alphabet: readonly string[] = ALPHABET,
): string {
  const at = Math.floor(next() * (text.length + 1));
  const roll = next();
  if (roll < 0.06) return text.slice(0, at) + text.slice(at + 1 + Math.floor(next() * 60));
  if (roll < 0.1) {
    const from = Math.floor(next() * text.length);
    return (
      text.slice(0, at) + text.slice(from, from + 1 + Math.floor(next() * 80)) + text.slice(at)
    );
  }
  if (roll < 0.5) {
    const piece = alphabet[Math.floor(next() * alphabet.length)] ?? 'a';
    return text.slice(0, at) + piece + text.slice(at);
  }
  if (roll < 0.85) {
    const length = 1 + Math.floor(next() * 3);
    return text.slice(0, at) + text.slice(at + length);
  }
  const piece = alphabet[Math.floor(next() * alphabet.length)] ?? 'a';
  return text.slice(0, at) + piece + text.slice(at + 1 + Math.floor(next() * 2));
}

const EDITED_CORPUS = [
  ...CORPUS.map(([label, doc]) => [label, doc, ALPHABET, 1 / 2] as const),
  ...LONG_BLOCK_CORPUS.map(([label, doc]) => [label, doc, ALPHABET, 1 / 4] as const),
  ...LONG_BLOCK_CORPUS.map(([label, doc]) => [`${label}-mdx`, doc, MDX_ALPHABET, 1 / 10] as const),
  ...MDX_CORPUS.map(([label, doc]) => [label, doc, MDX_ALPHABET, 1 / 6] as const),
  ...COMMENT_CORPUS.map(([label, doc]) => [label, doc, COMMENT_ALPHABET, 1 / 10] as const),
];

describe('the text of a printed page', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  for (const [label, doc, alphabet] of EDITED_CORPUS) {
    test(`${label}: read in parts equals read as one page, across chained random edits`, () => {
      for (let seed = 1; seed <= 4; seed++) {
        const next = rng(seed * 104_729 + label.length);
        const reader = createPrintedTextReader(mdManager, createEditorMdastMemo());
        let body = doc;
        for (let step = 0; step < 30; step++) {
          const page = mdManager.parseWithFallback(body);
          expect(reader.read(body, undefined), `${label} seed ${seed} step ${step}`).toEqual({
            ...authoredTextOf(page),
            blocks: blockTextsOf(page),
          });
          body = randomEdit(body, next, alphabet);
        }
      }
    });
  }
});

test('typing above and in a long table converts only what changed, once its text is known', () => {
  const rows = lines(300, (i) => `| Entry ${i}<br />more |`);
  const page = (title: string) => `# ${title}\n\nIntro\n\nText\n\n| a |\n| --- |\n${rows}\n`;
  const { manager } = createCountingManager();
  const reader = createPrintedTextReader(manager, createEditorMdastMemo());
  reader.read(page('Title'), undefined);
  const converted = vi.spyOn(manager, 'parseEditorMdast');
  for (const title of ['Titl', 'Titles', 'Titles x'])
    expect(reader.read(page(title), undefined).all).toContain('Entry299more');
  const inOneCell = page('Titles x').replace('Entry 7<', 'Entry 7th<');
  expect(reader.read(inOneCell, undefined).all).toContain('Entry7thmore');
  const rowsConverted = converted.mock.calls
    .flatMap(([blocks]) => blocks)
    .flatMap((block) => (block.type === 'table' ? block.children : []));
  expect(rowsConverted).not.toHaveLength(0);
  expect(rowsConverted.length).toBeLessThan(10);
});

describe('incremental editor-mdast reparse', () => {
  for (const [label, doc, alphabet, floor] of EDITED_CORPUS) {
    test(`${label}: every accepted reparse equals a full parse, across chained random edits`, () => {
      let reparsed = 0;
      let attempts = 0;
      for (let seed = 1; seed <= 8; seed++) {
        const next = rng(seed * 7919 + label.length);
        let base = parsed(doc);
        for (let step = 0; step < 30; step++) {
          const body = randomEdit(base.body, next, alphabet);
          attempts++;
          const expected = fullParseOrNull(body);
          if (expected === null) {
            base = parsed(doc);
            continue;
          }
          const children = reparseEditorMdast(mdManager, base, body);
          if (children === null) {
            base = parsed(body);
            continue;
          }
          reparsed++;
          expect(JSON.stringify(children), `${label} seed ${seed} step ${step}`).toBe(expected);
          base = { body, children };
        }
      }
      expect(attempts).toBe(240);
      expect(reparsed).toBeGreaterThan(attempts * floor);
    });
  }

  test('a definition anywhere in the document forces a full parse', () => {
    const base = parsed('[ref]: https://example.com\n\nsee [ref]\n\ntail\n');
    expect(reparseEditorMdast(mdManager, base, `${base.body}more\n`)).toBeNull();
  });

  test('an edit beside angle brackets or braces forces a full parse', () => {
    for (const [doc, edited] of [
      ['<details>\n\nbody\n\n</details>\n\ntail\n', '<details>\n\nbodyX\n\n</details>\n\ntail\n'],
      ['one\n\ntext {with braces}\n\nafter\n', 'one\n\ntext {with bracesX}\n\nafter\n'],
      ['one\n\ntwo\n\nthree\n', 'one\n\ntw<o\n\nthree\n'],
      ['one\n\ntwo <b>x</b>\n\nthree\n', 'one\n\ntwo <b>xy</b>\n\nthree\n'],
    ] as const) {
      expect(reparseEditorMdast(mdManager, parsed(doc), edited), edited).toBeNull();
    }
  });

  test('an edit that opens, closes or touches the mark of a comment forces a full parse', () => {
    for (const [doc, edited] of [
      ['one\n\n%\n\nhidden\n\n%%\n\ntail\n', 'one\n\n%%\n\nhidden\n\n%%\n\ntail\n'],
      ['one\n\n%%\n\nhidden\n\n%\n\ntail\n', 'one\n\n%%\n\nhidden\n\n%%\n\ntail\n'],
      ['<!--\n\n`-->`\n\ntwo\n\nthree\n', '<!--\n\n`-->`\n\ntwo\n\nthree\n\n-->\n'],
      ['%%\n\none\n\n%%\n\ntwo\n\nthree\n\n%%\n', '%%\n\none\n\n%%\ntwo\n\nthree\n\n%%\n'],
      [
        'one\n\ntwo\n\n%%\n\nthree\n\n%%\n\nfour\n\n%%\n',
        'one\n\ntwo\n%%\n\nthree\n\n%%\n\nfour\n\n%%\n',
      ],
    ] as const) {
      const base = parsed(doc);
      expect(
        base.children.every((node) => node.position !== undefined),
        doc,
      ).toBe(true);
      expect(reparseEditorMdast(mdManager, base, edited), edited).toBeNull();
    }
  });

  test('an edit beside a standalone comment block reparses only its window', () => {
    const filler = Array.from({ length: 40 }, (_, i) => `Filler ${i}.`).join('\n\n');
    for (const comment of [
      '%%\nhidden\n%%',
      '%%\n\nfirst\n\nsecond\n\n%%',
      '%% *one line* %%',
      '<!-- note -->',
      '<!--\nmulti\nline\n-->',
      '\n\n%%\nhidden\n%%\n\n',
    ]) {
      const doc = `${comment}\n\n${filler}\n\nedit here\n\n${filler}\n\n${comment}\n`;
      const base = parsed(doc);
      expect(base.children.some((node) => node.type === 'commentBlock')).toBe(true);
      const body = doc.replace('edit here', 'edit thereX');
      const { manager } = createCountingManager();
      let parsedBytes = 0;
      const original = manager.parseToEditorMdast.bind(manager);
      manager.parseToEditorMdast = (markdown: string) => {
        parsedBytes += markdown.length;
        return original(markdown);
      };
      const children = reparseEditorMdast(manager, base, body);
      expect(children, comment).not.toBeNull();
      expect(parsedBytes, comment).toBeLessThan(100);
      expect(JSON.stringify(children), comment).toBe(fullParse(body));
    }
  });

  test('an edit between JSX components, HTML and expressions reparses only its window', () => {
    const doc =
      '<Callout type="note">\n\nbody\n\n</Callout>\n\nplain {x} words\n\nedit here, a < b\n\n<Badge label="new" />\n\n<details>\n\nhidden\n\n</details>\n';
    const body = doc.replace('edit here', 'edit thereX');
    const children = reparseEditorMdast(mdManager, parsed(doc), body);
    expect(children).not.toBeNull();
    expect(JSON.stringify(children)).toBe(fullParse(body));
  });

  test('an unclosed HTML comment before the window forces a full parse', () => {
    const doc = 'one <!-- open\n\nmiddle\n\nlink https://x.y/z here\n\ntail\n';
    const body = doc.replace('here', 'hereX');
    expect(reparseEditorMdast(mdManager, parsed(doc), body)).toBeNull();
  });

  test('a byte-order mark forces a full parse', () => {
    const base = parsed('\uFEFFone\n\ntwo\n');
    expect(reparseEditorMdast(mdManager, base, '\uFEFFone\n\ntwoX\n')).toBeNull();
  });

  test('the window starts after a blank line, so an interrupting block keeps its context', () => {
    const previous = 'para\n*    *\nlazy\n\nnext\n\nlast\n';
    const body = 'para\n*    *\nlazy\n\nnextX\n\nlast\n';
    const children = reparseEditorMdast(mdManager, parsed(previous), body);
    expect(children).not.toBeNull();
    expect(JSON.stringify(children)).toBe(fullParse(body));
  });

  test('a leading block whose start moves is refused', () => {
    const base = parsed('\n\n\tcode line\n>\n(x\n');
    expect(reparseEditorMdast(mdManager, base, '\n\n\tcode line\nx\n')).toBeNull();
  });

  test('an edit that opens a fence swallowing later blocks is refused at the anchor', () => {
    const base = parsed('one\n\ntwo\n\nthree\n\nfour\n');
    expect(reparseEditorMdast(mdManager, base, 'one\n\n```\ntwo\n\nthree\n\nfour\n')).toBeNull();
  });

  test.each([
    ['document', Array.from({ length: 300 }, (_, i) => `Entry ${i} body text.`).join('\n\n')],
    ['list', Array.from({ length: 300 }, (_, i) => `- Entry ${i} body text.`).join('\n')],
    [
      'table',
      `| a |\n| --- |\n${Array.from({ length: 300 }, (_, i) => `| Entry ${i} body text. |`).join('\n')}`,
    ],
  ])('a one-character edit in a long %s parses a window, not the whole', (_, doc) => {
    const base = parsed(doc);
    const at = doc.indexOf('Entry 150') + 'Entry 150'.length;
    const body = `${doc.slice(0, at)}X${doc.slice(at)}`;
    const { manager, parses } = createCountingManager();
    let parsedBytes = 0;
    const original = manager.parseToEditorMdast.bind(manager);
    manager.parseToEditorMdast = (markdown: string) => {
      parsedBytes += markdown.length;
      return original(markdown);
    };
    const children = reparseEditorMdast(manager, base, body);
    expect(children).not.toBeNull();
    expect(parses()).toBe(1);
    expect(parsedBytes).toBeLessThan(200);
    expect(JSON.stringify(children)).toBe(fullParse(body));
  });
});

describe('map-driven splice with incremental reparse', () => {
  function editLeaf(json: JSONContent, blockIndex: number, edit: string): JSONContent | null {
    const clone = structuredClone(json) as JSONContent;
    const stack: JSONContent[] = clone.content?.[blockIndex] ? [clone.content[blockIndex]] : [];
    while (stack.length > 0) {
      const node = stack.pop();
      if (!node) continue;
      if (typeof node.text === 'string') {
        node.text = `${node.text}${edit}`;
        return clone;
      }
      for (const child of node.content ?? []) stack.push(child);
    }
    return null;
  }

  for (const [label, doc] of [...CORPUS, ...COMMENT_CORPUS]) {
    for (const form of ['canonical', 'non-canonical'] as const) {
      test(`${label} (${form}): typing splices equal full-parse splices`, () => {
        const start = form === 'canonical' ? mdManager.serialize(mdManager.parse(doc)) : doc;
        const memo = createEditorMdastMemo();
        const outcomes: string[] = [];
        let body = start;
        let pm = mdManager.parse(start);
        const next = rng(label.length * 31 + (form === 'canonical' ? 1 : 2));
        const blocks = pm.content?.length ?? 0;
        for (let step = 0; step < 30; step++) {
          const edited = editLeaf(pm, Math.floor(next() * blocks), step % 7 === 6 ? ' *x*' : 'k');
          if (!edited) continue;
          const incremental = computeMapDrivenBodySplice(body, edited, mdManager, {
            memo,
            reparse: { accept: () => true, onOutcome: (outcome) => outcomes.push(outcome) },
          });
          const full = computeMapDrivenBodySplice(body, edited, mdManager);
          expect(incremental, `${label} ${form} step ${step}`).toEqual(full);
          if (!full) break;
          body = body.slice(0, full.spliceStart) + full.newSlice + body.slice(full.spliceEnd);
          pm = edited;
        }
        if (label === 'prose' || label === 'standup' || label.startsWith('comment-')) {
          expect(outcomes).toContain('incremental');
        }
      });
    }
  }

  test('two body keys share one positioned tree across heading edits', () => {
    const memo = createEditorMdastMemo();
    const outcomes: string[] = [];
    const tail = '\n\nOne **bold** word\n\nTwo\n\nThree';
    let body = `# Title${tail}`;
    for (const title of ['# TitleX', '# TitleXY']) {
      const edited = title + tail;
      const splice = computeMapDrivenBodySplice(body, mdManager.parse(edited), mdManager, {
        memo,
        reparse: { accept: () => true, onOutcome: (outcome) => outcomes.push(outcome) },
      });
      expect.assert(splice);
      body = body.slice(0, splice.spliceStart) + splice.newSlice + body.slice(splice.spliceEnd);
      expect(body).toBe(edited);
      expect(memo.entry).toStrictEqual(parsed(edited));
      expect(memo.serialized).toStrictEqual(parsed(`${edited}\n`));
      expect(memo.entry?.children).toBe(memo.serialized?.children);
    }
    expect(outcomes).toEqual(['incremental', 'incremental']);
  });

  test('equal block bounds keep separate trees when list item positions differ', () => {
    const memo = createEditorMdastMemo();
    const body = '# Title\n\n01. a\n2. b\n  lazy\n3. c';
    const edited = body.replace('Title', 'TitleX');
    const serialized = '# TitleX\n\n1. a\n2. b\n   lazy\n3. c\n';
    const splice = computeMapDrivenBodySplice(body, mdManager.parse(edited), mdManager, {
      memo,
      reparse: { accept: () => true },
    });
    expect.assert(splice);
    expect(body.slice(0, splice.spliceStart) + splice.newSlice + body.slice(splice.spliceEnd)).toBe(
      edited,
    );
    expect(memo.entry).toStrictEqual(parsed(edited));
    expect(memo.serialized).toStrictEqual(parsed(serialized));
    expect(memo.entry?.children.map((node) => node.position)).toEqual(
      memo.serialized?.children.map((node) => node.position),
    );
    expect(memo.entry?.children).not.toBe(memo.serialized?.children);
  });

  test.each([
    [3, true],
    [120, false],
  ])('%i short lists directly below each other are read in parts: %s', (count, isInParts) => {
    const written = (word: string) =>
      Array.from({ length: count }, (_, list) =>
        lines(8, (item) => `${list % 2 ? '*' : '-'} ${list || item ? `item ${item}` : word}`),
      ).join('\n');
    const previous = written('first');
    const body = written('firstly');
    const { manager, work } = createCountingManager();

    const read = reparseEditorMdast(manager, parsed(previous), body);

    expect(read).toStrictEqual(parsed(body).children);
    expect(work().parsedLength < body.length).toBe(isInParts);
  });

  test('a reading in parts that the check before the splice made is held to the printed page, too', () => {
    const doc = 'one\n\ntwo\n\nthree\n';
    const page = mdManager.parse('one\n\ntwoA\n\nthree\n');
    const memo = createEditorMdastMemo();
    readEditorBlocks(mdManager, doc, memo);
    computeMapDrivenBodySplice(doc, mdManager.parse(doc), mdManager, { memo });
    readEditorBlocks(mdManager, mdManager.serialize(page), memo);
    const outcomes: string[] = [];

    const splice = computeMapDrivenBodySplice(doc, page, mdManager, {
      memo,
      reparse: { accept: () => false, onOutcome: (outcome) => outcomes.push(outcome) },
    });

    expect(outcomes).toEqual(['rejected']);
    expect(splice).toEqual(computeMapDrivenBodySplice(doc, page, mdManager));
  });

  test('a rejected incremental splice is recomputed from full parses', () => {
    const doc = 'one\n\ntwo\n\nthree\n';
    const memo = createEditorMdastMemo();
    const first = mdManager.parse('one\n\ntwoA\n\nthree\n');
    const firstSplice = computeMapDrivenBodySplice(doc, first, mdManager, {
      memo,
      reparse: { accept: () => true },
    });
    expect(firstSplice).not.toBeNull();
    if (!firstSplice) return;
    const body =
      doc.slice(0, firstSplice.spliceStart) +
      firstSplice.newSlice +
      doc.slice(firstSplice.spliceEnd);
    const outcomes: string[] = [];
    const second = mdManager.parse('one\n\ntwoAB\n\nthree\n');
    const splice = computeMapDrivenBodySplice(body, second, mdManager, {
      memo,
      reparse: { accept: () => false, onOutcome: (outcome) => outcomes.push(outcome) },
    });
    expect(outcomes).toEqual(['rejected']);
    expect(splice).toEqual(computeMapDrivenBodySplice(body, second, mdManager));
  });
});
