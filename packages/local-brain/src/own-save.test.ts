import { alignTokens } from '@inkeep/openknowledge-core/bridge';
import { expect, test } from 'vitest';
import { textBothHaveSeen } from './own-save.ts';

function referenceTextBothHaveSeen(synced: string, saved: string, file: string): string {
  const isText = (line: string) => line.trim() !== '';
  const hasWords = (line: string) => /[\p{L}\p{N}]/u.test(line);
  const before = synced.split('\n');
  const written = saved.split('\n');
  const theirs = file.split('\n');
  const changes = alignTokens(before, written);
  const added = changes.flatMap((change) => written.slice(change.sideStart, change.sideEnd));
  const removed = changes.flatMap((change) => before.slice(change.baseStart, change.baseEnd));
  const count = (lines: readonly string[]) => {
    const map = new Map<string, number>();
    for (const line of lines) map.set(line, (map.get(line) ?? 0) + 1);
    return (line: string) => map.get(line) ?? 0;
  };
  const inSave = count(written);
  const inFile = count(theirs);
  const holdsSameLines =
    added.filter(isText).every((line) => inFile(line) >= inSave(line)) &&
    removed.filter(hasWords).every((line) => inFile(line) <= inSave(line));
  if (!holdsSameLines || ![...added, ...removed].some(hasWords)) return synced;
  const edits = alignTokens(written, theirs);
  const leftAsSaved = changes.every(({ sideStart, sideEnd }) => {
    const textLines = written.slice(sideStart, sideEnd).findLastIndex(isText) + 1;
    const end = textLines > 0 ? sideStart + textLines : sideEnd;
    return edits.every((edit) => {
      const distance = textLines === 0 && edit.sideStart < edit.sideEnd ? 1 : 0;
      return edit.baseEnd + distance <= sideStart || end + distance <= edit.baseStart;
    });
  });
  return leftAsSaved ? saved : synced;
}

test('matches exhaustive interval comparison on boundary edits including blank-line deletions and adjacent insertions', () => {
  const alphabet = ['alpha', 'beta', 'gamma', '', '  ', '---'];
  let seed = 0x51a9_77c1;
  const nextInt = (limit: number) => {
    seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  };
  const buildDoc = (length: number) =>
    Array.from({ length }, () => alphabet[nextInt(alphabet.length)]).join('\n');

  let matchedSaved = 0;
  let fellBackToSynced = 0;
  for (let trial = 0; trial < 2_000; trial += 1) {
    const synced = buildDoc(1 + nextInt(8));
    const saved = buildDoc(1 + nextInt(8));
    const file = buildDoc(1 + nextInt(8));
    const expected = referenceTextBothHaveSeen(synced, saved, file);
    const actual = textBothHaveSeen(synced, saved, file);
    expect(actual).toBe(expected);
    if (actual === saved && saved !== synced) matchedSaved += 1;
    if (actual === synced && saved !== synced) fellBackToSynced += 1;
  }
  expect(matchedSaved).toBeGreaterThan(0);
  expect(fellBackToSynced).toBeGreaterThan(0);
});

test.for([
  {
    touching: 'a pure deletion',
    synced: ['keep', 'removed line', 'tail'],
    saved: ['keep', 'tail'],
    file: ['keep', 'inserted right at deletion', 'tail'],
  },
  {
    touching: 'an added blank line',
    synced: ['old', 'keep', 'tail'],
    saved: ['new', 'keep', '', 'tail'],
    file: ['new', 'keep', '', 'inserted right after blank', 'tail'],
  },
])('keeps an insertion touching $touching rejected', ({ synced, saved, file }) => {
  expect(textBothHaveSeen(synced.join('\n'), saved.join('\n'), file.join('\n'))).toBe(
    synced.join('\n'),
  );
});
