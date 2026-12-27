import { diffChars } from 'diff';
import type * as Y from 'yjs';
import { linesOf } from './line-forms.ts';

const LONGEST_EDIT = 200;
const LONGEST_PASTE = 2_000;
const SHORT_EDIT = 8;
const MOST_WORK = 20_000_000;

const END = '\0';

export type Hands = string;

export type Hand = 'server' | 'others';

const WROTE: Record<Hand, string> = { others: '0', server: '1' };

export const writerOf = (digit: string): Hand => (Number(digit) % 2 === 1 ? 'server' : 'others');

export function whoDeletedBefore(digit: string): Hand | undefined {
  const mark = Math.floor(Number(digit) / 2);
  if (mark === 0) return undefined;
  return mark === 1 ? 'server' : 'others';
}

const withDeletionBefore = (hands: Hands, hand: Hand): Hands =>
  hands === '' ? hands : `${(Number(hands[0]) % 2) + (hand === 'server' ? 2 : 4)}${hands.slice(1)}`;

interface Piece {
  readonly text: string;
  readonly hands: Hands;
}

interface Pieces {
  readonly piece: Piece;
  readonly rest: Pieces | undefined;
}

export interface WrittenText {
  readonly above: Pieces | undefined;
  readonly below: Pieces | undefined;
  readonly at: number;
  readonly end: string;
  readonly budget: { work: number };
}

export function writtenByOthers(text: string): WrittenText {
  return {
    above: undefined,
    below: { piece: { text, hands: WROTE.others.repeat(text.length) }, rest: undefined },
    at: 0,
    end: WROTE.others,
    budget: { work: MOST_WORK },
  };
}

const NOTHING: Piece = { text: '', hands: '' };

const join = (a: Piece, b: Piece): Piece => ({ text: a.text + b.text, hands: a.hands + b.hands });

const cut = ({ text, hands }: Piece, at: number): [Piece, Piece] => [
  { text: text.slice(0, at), hands: hands.slice(0, at) },
  { text: text.slice(at), hands: hands.slice(at) },
];

const onTop = (piece: Piece, rest: Pieces | undefined): Pieces | undefined =>
  piece.text === '' ? rest : { piece, rest };

function takeBelow(pieces: Pieces | undefined, count: number): [Piece, Pieces | undefined] {
  let taken = NOTHING;
  let left = pieces;
  while (left && taken.text.length < count) {
    const [own, others] = cut(left.piece, count - taken.text.length);
    taken = join(taken, own);
    left = onTop(others, left.rest);
  }
  return [taken, left];
}

function takeAbove(pieces: Pieces | undefined, count: number): [Piece, Pieces | undefined] {
  let taken = NOTHING;
  let left = pieces;
  while (left && taken.text.length < count) {
    const { piece, rest } = left;
    const [others, own] = cut(piece, Math.max(0, piece.text.length + taken.text.length - count));
    taken = join(own, taken);
    left = onTop(others, rest);
  }
  return [taken, left];
}

function openedAt(written: WrittenText, at: number): WrittenText {
  if (at < written.at) {
    const [moved, above] = takeAbove(written.above, written.at - at);
    return { ...written, at, above, below: onTop(moved, written.below) };
  }
  const [moved, below] = takeBelow(written.below, at - written.at);
  return { ...written, at, above: onTop(moved, written.above), below };
}

function wholePiece({ above, below }: WrittenText): Piece {
  const pieces: Piece[] = [];
  for (let left = above; left; left = left.rest) pieces.push(left.piece);
  pieces.reverse();
  for (let left = below; left; left = left.rest) pieces.push(left.piece);
  return {
    text: pieces.map(({ text }) => text).join(''),
    hands: pieces.map(({ hands }) => hands).join(''),
  };
}

const holdsServer = (hands: Hands): boolean => /[135]/.test(hands);

const mostEditsOfOneLine = (before: string, after: string): number =>
  Math.min(LONGEST_EDIT, Math.max(SHORT_EDIT, Math.max(before.length, after.length) / 2));

function mostEdits(before: string, after: string, hand: Hand): number {
  if (hand === 'others') return mostEditsOfOneLine(before, after);
  return before.length <= LONGEST_EDIT ? LONGEST_PASTE : LONGEST_EDIT;
}

const handsOfOthers = (replaced: Piece, insert: string): Hands =>
  replaced.text.at(-1) === insert.at(-1)
    ? WROTE.others.repeat(insert.length - 1) + replaced.hands.at(-1)
    : WROTE.others.repeat(insert.length);

interface Editor {
  readonly hand: Hand;
  readonly budget: { work: number };
}

function handsOnChange(
  replaced: Piece,
  insert: string,
  { hand, budget }: Editor,
  maxEditLength = mostEdits(replaced.text, insert, hand),
): Hands {
  if (insert.endsWith(replaced.text))
    return WROTE[hand].repeat(insert.length - replaced.text.length) + replaced.hands;
  const size = replaced.text.length + insert.length;
  budget.work -= size + Math.min(size, maxEditLength) ** 2 / 2;
  if (budget.work < 0) return handsOfOthers(replaced, insert);
  const changes = diffChars(replaced.text, insert, { maxEditLength });
  if (changes === undefined) return handsOnLines(replaced, insert, { hand, budget });
  let at = 0;
  let hands = '';
  let isGoneBefore = false;
  for (const { value, added, removed } of changes) {
    const kept = replaced.hands.slice(at, at + value.length);
    if (!added) at += value.length;
    if (added) hands += WROTE[hand].repeat(value.length);
    else if (!removed) hands += isGoneBefore ? withDeletionBefore(kept, hand) : kept;
    isGoneBefore = removed || (added && isGoneBefore);
  }
  return hands;
}

function handsOnLines(replaced: Piece, insert: string, editor: Editor): Hands {
  const from = linesOf(replaced.text);
  const to = linesOf(insert);
  if (from.length !== to.length || to.length === 1) return handsOfOthers(replaced, insert);
  let rest = replaced;
  return to
    .map((text, at) => {
      const [line, below] = cut(rest, from[at].length);
      rest = below;
      return handsOnChange(line, text, editor, mostEditsOfOneLine(line.text, text));
    })
    .join('');
}

interface Line {
  readonly marker: Piece;
  readonly words: Piece;
  readonly end: Piece;
}

function lineOf(line: Piece): Line {
  const [marker, rest] = cut(line, line.text.search(/[^\s\d>*+.)[\]-]|$/));
  const [words, end] = cut(rest, rest.text.trimEnd().length);
  return { marker, words, end };
}

type LinesGone = Map<string, Line>;

function handsOnRewrite(replaced: Piece, insert: string, gone: LinesGone, editor: Editor): Hands {
  const carried = new Set<string>();
  const lines = linesOf(insert).map((text) => {
    const { marker, words, end } = lineOf({ text, hands: '' });
    const line = words.text === '' ? undefined : gone.get(words.text);
    if (line === undefined) return { text };
    carried.add(words.text);
    const hands =
      handsOnChange(line.marker, marker.text, editor) +
      line.words.hands +
      handsOnChange(line.end, end.text, editor);
    return { text, hands };
  });
  let left = NOTHING;
  let rest = replaced;
  for (const { length } of linesOf(replaced.text)) {
    const [line, below] = cut(rest, length);
    if (!carried.has(lineOf(line).words.text)) left = join(left, line);
    rest = below;
  }
  const anew = lines.filter(({ hands }) => hands === undefined).map(({ text }) => text);
  let hands = handsOnChange(left, anew.join(''), editor);
  return lines
    .map((line) => {
      if (line.hands !== undefined) return line.hands;
      const own = hands.slice(0, line.text.length);
      hands = hands.slice(line.text.length);
      return own;
    })
    .join('');
}

interface Change {
  readonly at: number;
  readonly insert: string;
  readonly deleted: number;
}

export function changesIn(delta: Y.YTextEvent['delta']): Change[] {
  const changes: Change[] = [];
  let at = 0;
  let isTouching = false;
  for (const { retain, insert = '', delete: deleted = 0 } of delta) {
    if (retain !== undefined) {
      at += retain;
      isTouching = false;
      continue;
    }
    const last = isTouching ? changes.pop() : undefined;
    changes.push({
      at: last?.at ?? at,
      insert: (last?.insert ?? '') + insert,
      deleted: (last?.deleted ?? 0) + deleted,
    });
    at += deleted;
    isTouching = true;
  }
  return changes;
}

function linesGoneIn(
  before: WrittenText,
  changes: readonly Change[],
  { hand, budget }: Editor,
): LinesGone {
  const gone: LinesGone = new Map();
  const mayMoveLines =
    changes.some(({ deleted }) => deleted > 0) &&
    changes.some(({ insert }) => insert.includes('\n'));
  if (!mayMoveLines) return gone;
  let rest = wholePiece(before);
  budget.work -= rest.text.length;
  if (budget.work < 0) return gone;
  let at = 0;
  for (const change of changes) {
    const [, from] = cut(rest, change.at - at);
    let [replaced, below] = cut(from, change.deleted);
    for (const { length } of linesOf(replaced.text)) {
      const [line, next] = cut(replaced, length);
      const known = lineOf(line);
      if (hand === 'server' || holdsServer(line.hands)) gone.set(known.words.text, known);
      replaced = next;
    }
    rest = below;
    at = change.at + change.deleted;
  }
  return gone;
}

export function afterTextEvent(
  before: WrittenText,
  { delta }: Y.YTextEvent,
  hand: Hand,
): WrittenText {
  const changes = changesIn(delta);
  const { budget } = before;
  const editor = { hand, budget };
  const gone = linesGoneIn(before, changes, editor);
  let written = before;
  let grown = 0;
  for (const { at, insert, deleted } of changes) {
    const opened = openedAt(written, at + grown);
    grown += insert.length - deleted;
    const [replaced, rest] = takeBelow(opened.below, deleted);
    const [next, below] = takeBelow(rest, 1);
    const digit = next.text === '' ? opened.end : next.hands;
    const isAmongOthers =
      hand === 'others' && gone.size === 0 && !holdsServer(replaced.hands + digit);
    const from = join(replaced, { text: END, hands: digit });
    const hands = isAmongOthers
      ? WROTE.others.repeat(insert.length) + digit
      : budget.work < 0
        ? handsOnChange(from, insert + END, editor)
        : handsOnRewrite(from, insert + END, gone, editor);
    const end = hands.slice(insert.length);
    written = {
      budget,
      at: opened.at + insert.length,
      above: onTop({ text: insert, hands: hands.slice(0, insert.length) }, opened.above),
      below: onTop({ text: next.text, hands: end }, below),
      end: next.text === '' ? end : opened.end,
    };
  }
  return written;
}

export const wholeText = (written: WrittenText): string => wholePiece(written).text;

export const wholeHands = (written: WrittenText): Hands => wholePiece(written).hands + written.end;
