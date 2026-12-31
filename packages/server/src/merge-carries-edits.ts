import { SCRIPTS_WITHOUT_WORD_SPACES } from '@inkeep/openknowledge-core';
import { alignTokens } from '@inkeep/openknowledge-core/bridge';

const UNSPACED = String.raw`\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}${SCRIPTS_WITHOUT_WORD_SPACES}`;
const LINE_ENDS_INDENTS_AND_WORDS = new RegExp(
  String.raw`\n+|(?<![^\n])[ \t]+|[${UNSPACED}]|[^\s${UNSPACED}]+`,
  'gu',
);

interface Addition {
  readonly tokens: string;
  readonly startsLine: boolean;
  readonly wordBefore: string | undefined;
  readonly wordAfter: string | undefined;
}

const isWord = (token: string): boolean => /\S/.test(token);

const withoutRunsOfEmptyLines = (text: string): string => text.replace(/\n\s*\n/g, '\n\n');

const tokensOf = (text: string): string[] =>
  withoutRunsOfEmptyLines(text).match(LINE_ENDS_INDENTS_AND_WORDS) ?? [];

function wordFrom(tokens: readonly string[], at: number, step: -1 | 1): string | undefined {
  let place = at;
  while (place in tokens && !isWord(tokens[place])) place += step;
  return tokens[place];
}

function firstPlaceOf(
  tokens: readonly string[],
  from: number,
  to: number,
  earliest: number,
): number {
  let place = from;
  while (place > earliest && tokens[place - 1] === tokens[place - 1 + to - from]) place -= 1;
  return place;
}

function changesBetween(before: string, after: string) {
  const [was, is] = [tokensOf(before), tokensOf(after)];
  const removed: string[] = [];
  const additions: Addition[] = [];
  let unchangedFrom = 0;
  for (const { baseStart, baseEnd, sideStart, sideEnd } of alignTokens(was, is)) {
    if (baseStart < baseEnd) removed.push(was.slice(baseStart, baseEnd).join(' '));
    if (sideStart < sideEnd) {
      const from =
        baseStart === baseEnd ? firstPlaceOf(is, sideStart, sideEnd, unchangedFrom) : sideStart;
      const to = from + sideEnd - sideStart;
      const lineBefore = is[from]?.startsWith('\n') ? is[from] : is[from - 1];
      additions.push({
        tokens: is.slice(from, to).join(' '),
        startsLine: lineBefore === undefined || !isWord(lineBefore),
        wordBefore: wordFrom(is, from - 1, -1),
        wordAfter: wordFrom(is, to, 1),
      });
    }
    unchangedFrom = sideEnd;
  }
  return { removed: removed.join(' '), additions };
}

const standsWhereItWas = (there: Addition | undefined, here: Addition): boolean =>
  there?.tokens === here.tokens &&
  (there.startsLine || !here.startsLine) &&
  (there.wordBefore === here.wordBefore || there.wordAfter === here.wordAfter);

interface Merge {
  readonly base: string;
  readonly page: string;
  readonly source: string;
  readonly merged: string;
}

export function mergeCarriesEdits(merge: Merge): boolean {
  const onPage = changesBetween(merge.base, merge.page);
  const inText = changesBetween(merge.source, merge.merged);
  return (
    onPage.removed === inText.removed &&
    onPage.additions.length === inText.additions.length &&
    onPage.additions.every((addition, at) => standsWhereItWas(inText.additions[at], addition))
  );
}

const wordsOf = (text: string): string => text.replace(/<\/?mark\b[^<>]*>|==|\s+/g, '');

export function mergeHoldsNewWords({ base, page, merged }: Merge): boolean {
  return wordsOf(base) !== wordsOf(page) && wordsOf(merged) === wordsOf(page);
}
