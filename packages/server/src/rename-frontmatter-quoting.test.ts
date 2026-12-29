import { describe, expect, test } from 'vitest';
import {
  createAssetMoveRewriteContext,
  rewriteAssetLinksForMoves,
} from './managed-rename-rewrite.ts';
import { readPageFrontmatter } from './rename-reference-sites.ts';

const moved = (markdown: string, moves: Record<string, string>) =>
  rewriteAssetLinksForMoves(
    markdown,
    { from: 'trip.md', to: 'trip.md' },
    createAssetMoveRewriteContext(new Map(Object.entries(moves)), Object.keys(moves)),
  );

const move = (markdown: string, moves: Record<string, string>) => moved(markdown, moves).markdown;

const toQuoted = (markdown: string) => move(markdown, { 'img/logo.png': "img/team's logo.png" });

describe('an asset move keeps the frontmatter it rewrites readable', () => {
  test.each([
    [
      'a wiki link alone in a single-quoted value',
      "---\ncover: '[[img/logo.png]]'\n---\n# Trip\n",
      '---\ncover: "[[img/team\'s logo.png]]"\n---\n# Trip\n',
    ],
    [
      'an embed inside a single-quoted sentence',
      "---\nnote: 'it''s ![[img/logo.png]] here'\n---\n# Trip\n",
      '---\nnote: "it\'s ![[img/team\'s logo.png]] here"\n---\n# Trip\n',
    ],
    [
      'an embed in a single-quoted list item',
      "---\ngallery:\n  - '![[img/logo.png]]'\n---\n# Trip\n",
      '---\ngallery:\n  - "![[img/team\'s logo.png]]"\n---\n# Trip\n',
    ],
    [
      'an embed in a single-quoted value continued on the next line',
      "---\nnote: 'See\n  ![[img/logo.png]] here'\ntitle: Trip\n---\n# Trip\n",
      '---\nnote: "See ![[img/team\'s logo.png]] here"\ntitle: Trip\n---\n# Trip\n',
    ],
  ])('rewrites %s with the new name written literally', (_name, before, after) => {
    const result = toQuoted(before);

    expect(result).toBe(after);
    expect(readPageFrontmatter(result)).not.toBeNull();
  });

  test('keeps both apostrophes in a cover filename when the rewritten YAML still parses', () => {
    const result = moved("---\ncover: '[[img/logo.png]]'\n---\n", {
      'img/logo.png': "img/team''s.png",
    });

    expect(readPageFrontmatter(result.markdown)?.map.get('cover')).toBe("[[img/team''s.png]]");
    expect(result.rewrites).toBe(1);
  });

  test('counts a multiline embed once and preserves neighboring lines with CRLF', () => {
    const result = moved(
      "---\r\ntitle: Trip\r\nnote: 'See\r\n  ![[img/logo.png]]\r\n  here'\r\n---\r\n",
      {
        'img/logo.png': "img/team''s.png",
      },
    );

    expect(result.markdown).toBe(
      '---\r\ntitle: Trip\r\nnote: "See ![[img/team\'\'s.png]] here"\r\n---\r\n',
    );
    expect(result.rewrites).toBe(1);
  });

  test('counts every link a repaired row changes', () => {
    const result = moved("---\ngallery: ['[[img/logo.png]]', [[img/logo.png]]]\n---\n", {
      'img/logo.png': "img/team's logo.png",
    });

    expect(result.markdown).toBe(
      '---\ngallery: ["[[img/team\'s logo.png]]", [[img/team\'s logo.png]]]\n---\n',
    );
    expect(result.rewrites).toBe(2);
  });

  test('a later move finds the link a repair wrote', () => {
    const repaired = toQuoted("---\nnote: 'see ![[img/logo.png]] here'\n---\n");

    expect(move(repaired, { "img/team's logo.png": 'img/final.png' })).toBe(
      '---\nnote: "see ![[img/final.png]] here"\n---\n',
    );
  });

  test.each([
    [
      'a double-quoted value, escapes included',
      '---\nnote: "caf\\u00e9 [[img/logo.png]]"\n---\n',
      '---\nnote: "caf\\u00e9 [[img/team\'s logo.png]]"\n---\n',
    ],
    [
      'unquoted wiki links',
      '---\ncover: [[img/logo.png]]\ngallery: [[img/logo.png]]\n---\n',
      "---\ncover: [[img/team's logo.png]]\ngallery: [[img/team's logo.png]]\n---\n",
    ],
    [
      'a comment',
      '---\n# see [[img/logo.png]]\ntitle: x\n---\n',
      "---\n# see [[img/team's logo.png]]\ntitle: x\n---\n",
    ],
    [
      'the page body',
      '---\ntitle: Trip\n---\n![[img/logo.png]]\n',
      "---\ntitle: Trip\n---\n![[img/team's logo.png]]\n",
    ],
    [
      'a fenced example in a block value, which it leaves alone',
      '---\nexample: |\n  ~~~\n  ![[img/logo.png]]\n  ~~~\n---\n',
      '---\nexample: |\n  ~~~\n  ![[img/logo.png]]\n  ~~~\n---\n',
    ],
  ])('rewrites %s as before', (_name, before, after) => {
    expect(toQuoted(before)).toBe(after);
  });

  test.each([
    [
      'into the quoted name',
      "---\ncover: '[[img/b.png]]'\n---\n",
      '---\ncover: "[[img/a\'s.png]]"\n---\n',
    ],
    [
      'out of the quoted name',
      "---\ncover: '[[img/a''s.png]]'\n---\n",
      "---\ncover: '[[img/b.png]]'\n---\n",
    ],
  ])(
    'a cover follows its asset once when two assets swap names, moving %s',
    (_name, before, after) => {
      expect(move(before, { 'img/b.png': "img/a's.png", "img/a's.png": 'img/b.png' })).toBe(after);
    },
  );

  test('every cover row follows its asset when a key repeats', () => {
    expect(
      move('---\ncover: /img/a.png\ncover: /img/b.png\n---\n', { 'img/a.png': 'img/c.png' }),
    ).toBe('---\ncover: /img/c.png\ncover: /img/b.png\n---\n');
  });

  test('every cover follows its asset when only one of the new names needs quotes', () => {
    const result = move('---\ncover: /img/a.png\nbanner: /img/b.png\n---\n', {
      'img/a.png': 'img/trip: day 2.png',
      'img/b.png': 'img/c.png',
    });

    expect(readPageFrontmatter(result)?.map.toJSON()).toEqual({
      cover: '/img/trip: day 2.png',
      banner: '/img/c.png',
    });
  });
});

describe('a link in a property follows the file it names', () => {
  test.each([
    [
      'a blank in its address',
      'file: "[Map](my map.pdf) and [Map](./my map.pdf#page=2)" # [[my map.pdf]]',
      { 'my map.pdf': 'files/map.pdf' },
      'file: "[Map](files/map.pdf) and [Map](./files/map.pdf#page=2)" # [[map.pdf]]',
    ],
    [
      'an escaped letter',
      'file: "[Map](./caf\\xE9.pdf \\"caf\\xE9\\") \\\n  \\ [[caf\\u00e9.pdf|caf\\xE9]]"',
      { 'café.pdf': 'plan.pdf' },
      'file: "[Map](./plan.pdf \\"caf\\xE9\\") \\\n  \\ [[plan.pdf|caf\\xE9]]"',
    ],
    [
      'a doubled apostrophe',
      "files:\n  - '[[Hiker''s.pdf|the hiker''s]]'\n  - 'it''s\n    [Map](Hiker''s.pdf)'",
      { "Hiker's.pdf": "Walker's.pdf" },
      "files:\n  - '[[Walker''s.pdf|the hiker''s]]'\n  - 'it''s\n    [Map](Walker%27s.pdf)'",
    ],
    [
      'a colon in its new name',
      'file: see [[map.pdf]] # why\nmore: >-\n  a walk\n  to [[map.pdf]]',
      { 'map.pdf': 'Plan: 2025.pdf' },
      'file: "see [[Plan: 2025.pdf]]" # why\nmore: >-\n  a walk\n  to [[Plan: 2025.pdf]]',
    ],
    [
      'an embed of the same file beside it',
      "file: 'it''s ![[map.pdf]] and [[map.pdf]]'",
      { 'map.pdf': "Hiker's.pdf" },
      "file: \"it's ![[Hiker's.pdf]] and [[Hiker's.pdf]]\"",
    ],
    [
      'a new name a wiki link cannot hold',
      'file: "[[map.pdf]] [Map](map.pdf)"',
      { 'map.pdf': 'map #2.pdf' },
      'file: "[[map.pdf]] [Map](map%20%232.pdf)"',
    ],
    [
      'its bracket escaped',
      'file: "\\x5B\\x5Bmap.pdf]]"',
      { 'map.pdf': 'plan.pdf' },
      'file: "\\x5B\\x5Bplan.pdf]]"',
    ],
    [
      'a backslash in its new name',
      "file: '[Map](map.pdf) [Map](<map.pdf>) [Map](map.pdf#page=2)'",
      { 'map.pdf': 'a\\.pdf' },
      "file: '[Map](a\\\\.pdf) [Map](<a\\\\.pdf>) [Map](a\\\\.pdf#page=2)'",
    ],
    [
      'a backslash in its name when its folder changes',
      'file: "[Map](a\\\\\\\\.pdf)"',
      { 'a\\.pdf': 'files/a\\.pdf' },
      'file: "[Map](files/a\\\\\\\\.pdf)"',
    ],
  ])('with %s', (_, before, moves, after) => {
    const page = (properties: string) => `---\n${properties}\n---\n[[Page]]\n`;
    const result = moved(page(before), moves);
    expect(result.markdown).toBe(page(after));
    expect(result.rewrittenAssets).toEqual(new Set(Object.keys(moves)));
  });

  test('once when two files swap names', () => {
    const page = (first: string, second: string) =>
      `---\nfiles: ["[[${first}]] [Map](${second})", "![[${first}]]"]\nsee: "[[${second}]]" # [[${first}]]\n---\n`;
    const swap = { 'a.pdf': 'b.pdf', 'b.pdf': 'a.pdf' };
    const result = moved(page('a.pdf', 'b.pdf'), swap);
    expect(result.markdown).toBe(page('b.pdf', 'a.pdf'));
    expect(result.rewrites).toBe(5);
    expect(result.rewrittenAssets).toEqual(new Set(['a.pdf', 'b.pdf']));
  });
});
