import { alignmentBudget, alignTokens } from '@inkeep/openknowledge-core/bridge';
import {
  leavesLettersWithoutPlace,
  mergeInPieces,
  wordsWithBlankBefore as words,
} from '@inkeep/openknowledge-server/storage-runtime';
import * as Y from 'yjs';

const hasWord = (token: string) => /[\p{L}\p{N}]/u.test(token);

const GROUPED_BY_COMMAS = String.raw`(?<![\p{Nd},])\p{Nd}{1,3}(?:,\p{Nd}{3})+(?!,?\p{Nd})(?:\.\p{Nd}+)?`;
const DATE = String.raw`\p{Nd}+([-/])\p{Nd}+\1\p{Nd}+`;
const DIGITS_POINTS_AND_COLONS = String.raw`\p{Nd}+(?:[.:]\p{Nd}+)*`;
const NUMBER = new RegExp([GROUPED_BY_COMMAS, DATE, DIGITS_POINTS_AND_COLONS].join('|'), 'gu');
const NUMBER_IN_CELL = new RegExp([DATE, DIGITS_POINTS_AND_COLONS].join('|'), 'gu');
const QUOTED_CELL = /("(?:[^"]|"")*")/;
const WORDS_WITHOUT_BLANKS =
  /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Thai}\p{scx=Lao}\p{scx=Khmer}\p{scx=Myanmar}]/u;

function inventsNumber(current: string, text: string, merged: string, isCsv: boolean) {
  const numbers = (source: string) =>
    (isCsv ? source.split(QUOTED_CELL) : [source])
      .flatMap((part) => part.match(isCsv && !part.startsWith('"') ? NUMBER_IN_CELL : NUMBER) ?? [])
      .map((number) => number.replaceAll(',', '').replace(/^([\p{Nd}:]+)\.0+$/u, '$1'));
  const written = new Set([...numbers(current), ...numbers(text)]);
  return numbers(merged).some((number) => !written.has(number));
}

interface Change {
  readonly at: number;
  readonly until: number;
  readonly put: readonly string[];
}

function changesFrom(before: readonly string[], side: readonly string[]): Change[] {
  return alignTokens(before, side).map((hunk) => ({
    at: hunk.baseStart,
    until: hunk.baseEnd,
    put: side.slice(hunk.sideStart, hunk.sideEnd),
  }));
}

interface Insertion {
  readonly letters: string;
  readonly isWholeWords: boolean;
}

function insertionsByPlace(before: readonly string[], changes: readonly Change[]) {
  const starts = [0];
  for (const token of before) starts.push(starts[starts.length - 1] + token.length);
  const budget = alignmentBudget(starts[starts.length - 1]);
  const insertions = new Map<number, Insertion>();
  const insert = (place: number, put: readonly string[], isWholeWords: boolean) => {
    const letters = put.join('');
    if (letters.trim()) insertions.set(place, { letters, isWholeWords });
  };
  for (const { at, until, put } of changes) {
    if (at === until) {
      insert(starts[at], put, put.some(hasWord));
      continue;
    }
    const old = before.slice(at, until).join('').split('');
    const letters = put.join('').split('');
    for (const { baseStart, sideStart, sideEnd } of alignTokens(old, letters, budget))
      insert(starts[at] + baseStart, letters.slice(sideStart, sideEnd), false);
  }
  return insertions;
}

function hasUnwrittenWord(merged: string, sides: readonly string[]) {
  const wordsOf = (text: string) => text.match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const written = new Set(sides.flatMap(wordsOf));
  return wordsOf(merged).some((word) => !written.has(word) && !WORDS_WITHOUT_BLANKS.test(word));
}

function garblesPlace(
  before: readonly string[],
  theirs: readonly Change[],
  own: readonly Change[],
  meets: boolean,
  makesNewWord: () => boolean,
) {
  const drafted = insertionsByPlace(before, own);
  const shared = [...insertionsByPlace(before, theirs)].flatMap(([place, added]) => {
    const draft = drafted.get(place);
    return draft ? [{ added, draft }] : [];
  });
  const isRepeated = shared.some(
    ({ added, draft }) =>
      added.letters === draft.letters && !(added.isWholeWords && draft.isWholeWords),
  );
  return isRepeated || ((meets || shared.length > 0) && makesNewWord());
}

function linesWithWords(tokens: readonly string[]) {
  const lines = tokens.join('').split('\n').filter(hasWord);
  return new Set(lines.map((line) => line.replace(/^[^\p{L}\p{N}]*\s/u, '').trimEnd()));
}

function repeatsAddition(
  before: readonly string[],
  theirs: readonly Change[],
  own: readonly Change[],
) {
  const known = linesWithWords(before);
  const addsNews = (put: readonly string[]) =>
    put.some(hasWord) &&
    (!put.includes('\n') || [...linesWithWords(put)].some((line) => !known.has(line)));
  const additions = (changes: readonly Change[]) =>
    changes.filter(({ at, until, put }) => at === until && addsNews(put));
  const drafts = new Map(additions(own).map(({ at, put }) => [at, put]));
  return additions(theirs).some(({ at, put: added }) => {
    const draft = drafts.get(at);
    if (!draft) return false;
    if (draft.every(hasWord) && alignTokens(added, draft).every((h) => h.baseStart === h.baseEnd))
      return true;
    const [ofTheirs, ofOwn] = [added, draft].map(linesWithWords);
    const [fewer, more] = ofOwn.size < ofTheirs.size ? [ofOwn, ofTheirs] : [ofTheirs, ofOwn];
    if ([...fewer].every((line) => more.has(line))) return true;
    const [shorter, longer] = draft.length < added.length ? [draft, added] : [added, draft];
    const isBegun = shorter.every((token, i) => token === longer[i]);
    return isBegun && !hasWord(longer[shorter.length] ?? '');
  });
}

interface JoinedChanges {
  readonly text: string | undefined;
  readonly meets: boolean;
  readonly isCertain: boolean;
}

function joinChanges(
  before: readonly string[],
  theirs: readonly Change[],
  own: readonly Change[],
  unit: 'word' | 'line',
): JoinedChanges {
  const changes = [...theirs, ...own].sort((a, b) => a.at - b.at || a.until - b.until);
  let joined = '';
  let reached = 0;
  let meets = false;
  let isCertain = true;
  let isJoined = true;
  let last: Change | undefined;
  for (const change of changes) {
    const { at, until, put } = change;
    if (at < reached || (last?.at === at && last.until === until)) {
      const bothDelete = put.length === 0 && last?.put.length === 0;
      const isInside = until <= reached || last?.at === at;
      isJoined &&= bothDelete && (isInside || unit === 'line');
      isCertain = false;
    } else if (last && at === reached) {
      meets = true;
    }
    joined += before.slice(reached, at).join('') + put.join('');
    reached = Math.max(reached, until);
    last = change;
  }
  const text = isJoined ? joined + before.slice(reached).join('') : undefined;
  return { text, meets, isCertain };
}

function joinedByLines(base: string, current: string, text: string) {
  const linesOf = (page: string) => page.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const [before, theirs, own] = [base, current, text].map(linesOf);
  const { text: joined } = joinChanges(
    before,
    changesFrom(before, theirs),
    changesFrom(before, own),
    'line',
  );
  if (joined === undefined) return undefined;
  const written = new Set([...before, ...theirs, ...own]);
  return linesOf(joined).every((line) => written.has(line)) ? joined : undefined;
}

function hasSameLines(one: string, other: string) {
  const sorted = (text: string) => text.split('\n').sort().join('\n');
  return sorted(one) === sorted(other);
}

type JoinedPage = 'exact' | 'damaged' | 'unclear';

function judgeChanges(base: string, current: string, text: string, merged: string): JoinedPage {
  const before = words(base);
  const theirs = changesFrom(before, words(current));
  const own = changesFrom(before, words(text));
  const { text: joined, meets, isCertain } = joinChanges(before, theirs, own, 'word');
  const isExact = joined === merged;
  if (isCertain && joined !== undefined && !isExact && !hasSameLines(joined, merged))
    return 'damaged';
  const makesNewWord = () => hasUnwrittenWord(merged, [current, text]);
  if (
    garblesPlace(before, theirs, own, meets, makesNewWord) ||
    repeatsAddition(before, theirs, own)
  )
    return 'damaged';
  return isExact || joinedByLines(base, current, text) === merged ? 'exact' : 'unclear';
}

export function judgeRewrite(
  page: Y.Doc,
  update: Uint8Array,
  { base, text, readState }: { base: string; text: string; readState: Uint8Array },
  name: string,
): JoinedPage {
  const current = page.getText('source').toString();
  if (base === current) return 'unclear';
  const copy = new Y.Doc();
  try {
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(page));
    const pieces = mergeInPieces(copy, update, readState);
    const merged = copy.getText('source').toString();
    if (inventsNumber(current, text, merged, /\.csv$/i.test(name))) return 'damaged';
    const joined = judgeChanges(base, current, text, merged);
    return joined === 'unclear' && leavesLettersWithoutPlace(pieces) ? 'damaged' : joined;
  } finally {
    copy.destroy();
  }
}
