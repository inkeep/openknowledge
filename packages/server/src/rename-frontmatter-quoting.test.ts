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
      'a wiki link inside a single-quoted sentence',
      "---\nnote: 'it''s [[img/logo.png]] here'\n---\n# Trip\n",
      '---\nnote: "it\'s [[img/team\'s logo.png]] here"\n---\n# Trip\n',
    ],
    [
      'a single-quoted list item',
      "---\ngallery:\n  - '[[img/logo.png]]'\n---\n# Trip\n",
      '---\ngallery:\n  - "[[img/team\'s logo.png]]"\n---\n# Trip\n',
    ],
    [
      'a single-quoted value continued on the next line',
      "---\nnote: 'See\n  [[img/logo.png]] here'\ntitle: Trip\n---\n# Trip\n",
      '---\nnote: "See [[img/team\'s logo.png]] here"\ntitle: Trip\n---\n# Trip\n',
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

  test('counts a multiline link once and preserves neighboring lines with CRLF', () => {
    const result = moved(
      "---\r\ntitle: Trip\r\nnote: 'See\r\n  [[img/logo.png]]\r\n  here'\r\n---\r\n",
      {
        'img/logo.png': "img/team''s.png",
      },
    );

    expect(result.markdown).toBe(
      '---\r\ntitle: Trip\r\nnote: "See [[img/team\'\'s.png]] here"\r\n---\r\n',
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
    const repaired = toQuoted("---\nnote: 'see [[img/logo.png]] here'\n---\n");

    expect(move(repaired, { "img/team's logo.png": 'img/final.png' })).toBe(
      '---\nnote: "see [[img/final.png]] here"\n---\n',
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
