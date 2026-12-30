import { type HeadingEntry, toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import type { Text } from 'yjs';
import type { PageHeadingsRead } from './source-heading-lines';

interface LetterRun {
  readonly at: number;
  readonly client: number;
  readonly clock: number;
}

export interface PageLetters {
  readonly source: string;
  readonly runs: readonly LetterRun[];
}

export function readPageLetters(text: Text): PageLetters {
  const runs: LetterRun[] = [];
  let at = 0;
  for (let item = text._start; item !== null; item = item.right) {
    if (item.deleted || !item.countable) continue;
    runs.push({ at, client: item.id.client, clock: item.id.clock });
    at += item.length;
  }
  return { source: text.toString(), runs };
}

function lineRange(source: string, line: number) {
  let from = 0;
  for (let i = 0; i < line; i++) from = source.indexOf('\n', from) + 1;
  const end = source.indexOf('\n', from);
  return { from, until: end < 0 ? source.length : end };
}

function firstLetterLeft(
  text: Text,
  { source, runs }: PageLetters,
  { from, until }: { from: number; until: number },
): number | undefined {
  const letters = runs.flatMap(({ at, client, clock }, i) => {
    const start = Math.max(from, at);
    const end = Math.min(until, runs[i + 1]?.at ?? source.length);
    return start < end ? [{ client, first: clock + start - at, last: clock + end - at - 1 }] : [];
  });
  let at = 0;
  for (let item = text._start; item !== null; item = item.right) {
    if (item.deleted || !item.countable) continue;
    const { client, clock } = item.id;
    const { clock: lastClock } = item.lastId;
    const kept = letters.filter(
      (run) => run.client === client && run.first <= lastClock && clock <= run.last,
    );
    if (kept.length > 0) return at + Math.max(0, Math.min(...kept.map((run) => run.first)) - clock);
    at += item.length;
  }
  return undefined;
}

export function clickedHeadingNow(
  text: Text,
  { letters, read, row }: { letters: PageLetters; read: PageHeadingsRead; row: number },
  now: PageHeadingsRead,
): number | undefined {
  const offset = firstLetterLeft(text, letters, lineRange(read.source, read.lines[row]));
  if (offset !== undefined) {
    const line = now.source.slice(0, offset).split('\n').length - 1;
    return now.lines.includes(line) ? now.lines.indexOf(line) : undefined;
  }
  const name = toWikiLinkSlug(read.headings[row].text);
  const hasName = (heading: HeadingEntry) => toWikiLinkSlug(heading.text) === name;
  const isUnique = [read, now].every(({ headings }) => headings.filter(hasName).length === 1);
  return isUnique ? now.headings.findIndex(hasName) : undefined;
}
