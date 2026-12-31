import { alignTokens } from '@inkeep/openknowledge-core/bridge';

type Lines = readonly string[];
type Change = ReturnType<typeof alignTokens>[number];

const isText = (line: string): boolean => line.trim() !== '';
const hasWords = (line: string): boolean => /[\p{L}\p{N}]/u.test(line);

const linesOf = (text: string): Lines => text.split('\n');

function isLeftAsSaved(
  saved: Lines,
  edits: readonly Change[],
  firstEdit: number,
  { sideStart, sideEnd }: Change,
): boolean {
  const textLines = saved.slice(sideStart, sideEnd).findLastIndex(isText) + 1;
  const end = textLines > 0 ? sideStart + textLines : sideEnd;
  for (let index = firstEdit; index < edits.length; index += 1) {
    const edit = edits[index];
    if (edit.baseStart > sideEnd) break;
    const distance = textLines === 0 && edit.sideStart < edit.sideEnd ? 1 : 0;
    if (edit.baseEnd + distance > sideStart && end + distance > edit.baseStart) return false;
  }
  return true;
}

function timesOf(lines: Lines): (line: string) => number {
  const times = new Map<string, number>();
  for (const line of lines) times.set(line, (times.get(line) ?? 0) + 1);
  return (line) => times.get(line) ?? 0;
}

export function textBothHaveSeen(synced: string, saved: string, file: string): string {
  const [before, written, theirs] = [linesOf(synced), linesOf(saved), linesOf(file)];
  const changes = alignTokens(before, written);
  const added = changes.flatMap((change) => written.slice(change.sideStart, change.sideEnd));
  const removed = changes.flatMap((change) => before.slice(change.baseStart, change.baseEnd));
  const [inSave, inFile] = [timesOf(written), timesOf(theirs)];
  const holdsSameLines =
    added.filter(isText).every((line) => inFile(line) >= inSave(line)) &&
    removed.filter(hasWords).every((line) => inFile(line) <= inSave(line));
  if (!holdsSameLines || ![...added, ...removed].some(hasWords)) return synced;
  const edits = alignTokens(written, theirs);
  let first = 0;
  for (const change of changes) {
    while (first < edits.length && edits[first].baseEnd < change.sideStart) first += 1;
    if (!isLeftAsSaved(written, edits, first, change)) return synced;
  }
  return saved;
}

export function keepsLinesOfBoth(page: string, file: string, merged: string): boolean {
  const wordsOf = (text: string): ReadonlySet<string> =>
    new Set(linesOf(text).map((line) => line.replace(/^\P{L}+/u, '')));
  const [inFile, inMerged] = [wordsOf(file), wordsOf(merged)];
  return [...wordsOf(page)].every((words) => !inFile.has(words) || inMerged.has(words));
}
