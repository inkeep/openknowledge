import { containsConflictMarkers } from '@inkeep/openknowledge-server/merge';
import { describe, expect, test } from 'vitest';
import { bringsConflictMarkers, containsConflictBlock } from './conflict-block.ts';

describe('containsConflictBlock', () => {
  test('a complete merge block is a conflict', () => {
    expect(
      containsConflictBlock('intro\n<<<<<<< ours\nmine\n=======\ntheirs\n>>>>>>> theirs\n'),
    ).toBe(true);
  });

  test('a diff3 block with a base section is a conflict', () => {
    expect(
      containsConflictBlock(
        '<<<<<<< ours\nmine\n||||||| base\norig\n=======\ntheirs\n>>>>>>> theirs\n',
      ),
    ).toBe(true);
  });

  test('a block with CRLF line endings or bare markers is a conflict', () => {
    expect(containsConflictBlock('<<<<<<< a\r\nx\r\n=======\r\ny\r\n>>>>>>> b\r\n')).toBe(true);
    expect(containsConflictBlock('<<<<<<<\nx\n=======\ny\n>>>>>>>\n')).toBe(true);
  });

  test('a setext heading underline of exactly seven equals signs is not a conflict', () => {
    const setext = 'Release Notes\n=======\n\nWe shipped it.\n';
    expect(containsConflictMarkers(setext)).toBe(true);
    expect(containsConflictBlock(setext)).toBe(false);
  });

  test('stray markers that never form a block are not a conflict', () => {
    expect(containsConflictBlock('<<<<<<< ours\nmine\n')).toBe(false);
    expect(containsConflictBlock('prose\n>>>>>>> theirs\n')).toBe(false);
    expect(containsConflictBlock('<<<<<<< ours\nmine\n>>>>>>> theirs\n')).toBe(false);
    expect(containsConflictBlock('>>>>>>> a\n=======\n<<<<<<< b\n')).toBe(false);
  });

  test('markers that are only part of a longer run are not block lines', () => {
    expect(containsConflictBlock('<<<<<<<< a\n========\n>>>>>>>> b\n')).toBe(false);
    expect(containsConflictBlock('<<<<<<< a\n======= not alone\n>>>>>>> b\n')).toBe(false);
  });
});

describe('bringsConflictMarkers', () => {
  const BLOCK = '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> x\n';

  test.each([
    { left: 'the whole block', incoming: `intro\n\n${BLOCK}` },
    { left: 'the block without its first marker', incoming: 'intro\n\na\n=======\nb\n>>>>>>> x\n' },
    { left: 'the block without its last marker', incoming: 'intro\n\n<<<<<<< HEAD\na\n=======\n' },
    { left: 'one bare CRLF marker', incoming: 'intro\r\n<<<<<<<\r\n' },
  ])('a file that holds $left of a new conflict still holds markers', ({ incoming }) => {
    expect(bringsConflictMarkers('note.md', 'intro\n', incoming)).toBe(true);
    expect(bringsConflictMarkers('script.py', 'intro\n', incoming)).toBe(true);
  });

  test('a second conflict in a file that already held one brings markers', () => {
    expect(bringsConflictMarkers('fixture.txt', BLOCK, `${BLOCK}\n${BLOCK}`)).toBe(true);
  });

  test.each(['git-guide.md', 'fixture.txt'])(
    'an edit in or around markers %s already held at the last sync brings none',
    (relPath) => {
      const edited = `${BLOCK.replace('\nb\n', '\nb, reworked\n')}\nend\n`;
      expect(bringsConflictMarkers(relPath, `intro\n\n${BLOCK}`, edited)).toBe(false);
    },
  );

  test.each([
    { quoted: 'a whole block', lines: BLOCK },
    { quoted: 'only the last marker', lines: '>>>>>>> x\n' },
  ])(
    '$quoted inside a code block of a Markdown page is text, and outside one it is not',
    ({ lines }) => {
      const page = `intro\n\n\`\`\`text\n${lines}\`\`\`\n`;
      expect(bringsConflictMarkers('git-guide.md', 'intro\n', page)).toBe(false);
      expect(bringsConflictMarkers('script.py', 'intro\n', page)).toBe(true);
    },
  );

  const CODE = '```ts\nconst a = 1;\n';
  const ENDS_IN_BOTH_SIDES = `${CODE}<<<<<<< HEAD\nconst b = 1;\n\`\`\`\n\nmine\n=======\nconst b = 2;\n\`\`\`\n\ntheirs\n>>>>>>> x\n`;
  const ENDS_IN_ONE_SIDE = `${CODE}<<<<<<< HEAD\nconst b = 1;\n\`\`\`\n\nmine\n=======\nconst b = 2;\n>>>>>>> x\n`;

  test.each([
    { sides: 'both sides', incoming: ENDS_IN_BOTH_SIDES },
    { sides: 'one side', incoming: ENDS_IN_ONE_SIDE },
  ])('a code block that $sides of a conflict end does not hide its markers', ({ incoming }) => {
    expect(bringsConflictMarkers('note.md', 'intro\n', incoming)).toBe(true);
  });

  test('a setext heading brings no markers', () => {
    expect(bringsConflictMarkers('note.md', 'Title\n', 'Title\n=======\n')).toBe(false);
  });
});
