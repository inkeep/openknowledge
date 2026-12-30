import { alignTokens } from '@inkeep/openknowledge-core/bridge';
import { getLogger } from '@inkeep/openknowledge-server';
import {
  type DocId,
  isFolderChangeSession,
  isFolderImportSession,
  isOwnEntrySession,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { CLOUD_IDLE_THRESHOLD_MS } from '@inkeep/openknowledge-sqlite-storage/history/timeline-grouping';
import {
  readBinaryPayloadRange,
  StoredPayloadIntegrityError,
} from '@inkeep/openknowledge-sqlite-storage/persistence/payloads';
import {
  applyStoredUpdate,
  replayDocStateInTransaction,
} from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import * as Y from 'yjs';

const log = getLogger('local-file-intake');

const MOST_ROWS = 1_000;

interface StoredPage {
  readonly docId: DocId;
  readonly epoch: string;
  readonly seq: number;
}

interface EntryRow {
  readonly seq: number;
  readonly session: string;
  readonly actor_timestamp: number;
}

interface Letters {
  readonly text: string;
  readonly typed: Uint8Array;
}

interface Token {
  readonly text: string;
  readonly at: number;
  readonly isWord: boolean;
}

type StandingWord = readonly [before: Token, after: Token];

type Cell = readonly Token[];

function linesOfCells(text: string): Cell[][] {
  let start = 0;
  const tokens = (cell: string): Cell => {
    const at = start;
    start += cell.length + 1;
    return [...cell.matchAll(/([\p{L}\p{M}\p{N}\p{Sc}\p{So}]+)|\S/gu)].map(
      ({ 0: token, 1: word, index }) => ({
        text: token,
        at: at + index,
        isWord: word !== undefined,
      }),
    );
  };
  return text.split('\n').map((line) => line.split('|').map(tokens));
}

function wordsOf(tokens: Cell): Token[] {
  return tokens.filter(({ isWord }) => isWord);
}

const textOf = (cell: Cell) =>
  wordsOf(cell)
    .map(({ text }) => text)
    .join(' ');

function alignedPairs(before: readonly string[], after: readonly string[]) {
  const hunks = alignTokens(before, after);
  const pairs: { x: number; y: number }[] = [];
  let x = 0;
  let y = 0;
  for (const { baseStart, baseEnd, sideEnd } of [
    ...hunks,
    { baseStart: before.length, baseEnd: before.length, sideEnd: after.length },
  ]) {
    for (; x < baseStart; x++, y++) pairs.push({ x, y });
    x = baseEnd;
    y = sideEnd;
  }
  return { hunks, pairs };
}

function wordPairs(before: Cell, after: Cell): StandingWord[] {
  const twins = wordsOf(after);
  return wordsOf(before).map((word, at) => [word, twins[at]]);
}

function standingInChangedCells(before: Cell, after: Cell): StandingWord[] {
  const old = wordsOf(before);
  const now = wordsOf(after);
  const oldPlace = new Map(old.map((word, place) => [word, place]));
  const newPlace = new Map(now.map((word, place) => [word, place]));
  const { pairs } = alignedPairs(
    before.map(({ text }) => text),
    after.map(({ text }) => text),
  );
  const matched = pairs.flatMap(({ x, y }) => {
    const [from, to] = [oldPlace.get(before[x]), newPlace.get(after[y])];
    return from === undefined || to === undefined ? [] : [{ from, to }];
  });
  const onlyAdds = matched.length === old.length;
  const isSame = (from: number, to: number) => old[from]?.text === now[to]?.text;
  return matched
    .filter(({ from, to }) => onlyAdds || isSame(from - 1, to - 1) || isSame(from + 1, to + 1))
    .map(({ from, to }) => [old[from], now[to]]);
}

function standingInChangedLines(
  before: readonly (readonly Cell[])[],
  after: readonly (readonly Cell[])[],
): StandingWord[] {
  const isSameTable =
    before.length === after.length &&
    before.every((line, row) => line.length > 1 && line.length === after[row].length);
  if (isSameTable)
    return before.flatMap((line, row) =>
      line.flatMap((cell, column) => standingInChangedCells(cell, after[row][column])),
    );
  const old = before.flat();
  const now = after.flat();
  const { hunks, pairs } = alignedPairs(old.map(textOf), now.map(textOf));
  return [
    ...pairs.flatMap(({ x, y }) => wordPairs(old[x], now[y])),
    ...hunks.flatMap(({ baseStart, baseEnd, sideStart, sideEnd }) =>
      standingInChangedCells(
        old.slice(baseStart, baseEnd).flat(),
        now.slice(sideStart, sideEnd).flat(),
      ),
    ),
  ];
}

function standingWords(before: string, after: string): StandingWord[] {
  const old = linesOfCells(before);
  const now = linesOfCells(after);
  const lineText = (line: readonly Cell[]) => line.map(textOf).join('|');
  const { hunks, pairs } = alignedPairs(old.map(lineText), now.map(lineText));
  const added = new Map<string, number[]>();
  for (const { sideStart, sideEnd } of hunks)
    for (let y = sideStart; y < sideEnd; y++) {
      const places = added.get(lineText(now[y]));
      if (places) places.push(y);
      else added.set(lineText(now[y]), [y]);
    }
  for (const { baseStart, baseEnd } of hunks.toReversed())
    for (let x = baseEnd - 1; x >= baseStart; x--) {
      const y = added.get(lineText(old[x]))?.pop();
      if (y !== undefined) pairs.push({ x, y });
    }
  const oldLines = new Set(pairs.map(({ x }) => x));
  const newLines = new Set(pairs.map(({ y }) => y));
  return [
    ...pairs.flatMap(({ x, y }) => wordPairs(old[x].flat(), now[y].flat())),
    ...hunks.flatMap(({ baseStart, baseEnd, sideStart, sideEnd }) =>
      standingInChangedLines(
        old.slice(baseStart, baseEnd).filter((_, at) => !oldLines.has(baseStart + at)),
        now.slice(sideStart, sideEnd).filter((_, at) => !newLines.has(sideStart + at)),
      ),
    ),
  ];
}

function wordsTaken(shown: string, saved: string): Token[] {
  const standing = new Set(standingWords(shown, saved).map(([{ at }]) => at));
  return wordsOf(linesOfCells(shown).flat(2)).filter(({ at }) => !standing.has(at));
}

function rowsOfOpenEntry(tx: BrainTransaction, { docId, epoch, seq }: StoredPage): EntryRow[] {
  const { rows } = tx.query<EntryRow>(
    `SELECT seq, session, actor_timestamp FROM doc_updates
      WHERE doc_id = ? AND epoch = ? AND seq <= ? ORDER BY seq DESC LIMIT ?`,
    [docId, epoch, seq, MOST_ROWS],
  );
  let newer = Date.now();
  const closed = rows.findIndex(({ session, actor_timestamp }) => {
    const isPause = newer - actor_timestamp > CLOUD_IDLE_THRESHOLD_MS;
    newer = actor_timestamp;
    return isPause || isOwnEntrySession(session);
  });
  return (closed === -1 ? rows : rows.slice(0, closed)).reverse();
}

function cameFromFolder({ session }: EntryRow): boolean {
  return isFolderChangeSession(session) || isFolderImportSession(session);
}

function changedLines(text: string, delta: Y.YTextEvent['delta']): { head: number; tail: number } {
  const read = delta.reduce((sum, { retain = 0, delete: gone = 0 }) => sum + retain + gone, 0);
  const lineEnd = text.indexOf('\n', read);
  return {
    head: text.slice(0, delta[0]?.retain ?? 0).lastIndexOf('\n') + 1,
    tail: lineEnd === -1 ? 0 : text.length - lineEnd,
  };
}

function rewritten(
  { text, typed }: Letters,
  next: string,
  delta: Y.YTextEvent['delta'],
  isTyping: boolean,
): Letters {
  const flags = new Uint8Array(next.length).fill(isTyping ? 1 : 0);
  const isGone = new Uint8Array(text.length).fill(1);
  const isNew = new Uint8Array(next.length).fill(1);
  let from = 0;
  let to = 0;
  const stay = (length: number) => {
    flags.set(typed.subarray(from, from + length), to);
    isGone.fill(0, from, from + length);
    isNew.fill(0, to, to + length);
    from += length;
    to += length;
  };
  for (const { retain, delete: gone, insert } of delta) {
    if (retain) stay(retain);
    else if (gone) from += gone;
    else if (typeof insert === 'string') to += insert.length;
  }
  stay(text.length - from);
  const { head, tail } = changedLines(text, delta);
  for (const [word, twin] of standingWords(
    text.slice(head, text.length - tail),
    next.slice(head, next.length - tail),
  )) {
    const [before, after] = [head + word.at, head + twin.at];
    const { length } = word.text;
    if (!isGone.subarray(before, before + length).includes(1)) continue;
    if (!isNew.subarray(after, after + length).includes(1)) continue;
    flags.set(typed.subarray(before, before + length), after);
  }
  return { text: next, typed: flags };
}

function lettersOfOpenEntry(
  tx: BrainTransaction,
  page: StoredPage,
  rows: readonly EntryRow[],
): Letters {
  const before = rows[0].seq - 1;
  const replayed = new Y.Doc();
  try {
    replayDocStateInTransaction(tx, replayed, page.docId, page.epoch, before);
    const source = replayed.getText('source');
    const text = source.toString();
    let letters: Letters = { text, typed: new Uint8Array(text.length) };
    let isTyping = false;
    source.observe(({ delta }) => {
      letters = rewritten(letters, source.toString(), delta, isTyping);
    });
    const updates = readBinaryPayloadRange(tx, 'update', page, before, page.seq);
    for (const [at, update] of updates.entries()) {
      isTyping = !cameFromFolder(rows[at]);
      applyStoredUpdate(replayed, update);
    }
    return letters;
  } finally {
    replayed.destroy();
  }
}

export function takesTypedWords(
  tx: BrainTransaction,
  page: StoredPage,
  shown: string,
  saved: string,
): boolean {
  const rows = rowsOfOpenEntry(tx, page);
  if (rows.every(cameFromFolder)) return false;
  const taken = wordsTaken(shown, saved);
  if (taken.length === 0) return false;
  try {
    const { typed } = lettersOfOpenEntry(tx, page, rows);
    return taken.some(({ text, at }) => typed.subarray(at, at + text.length).includes(1));
  } catch (err) {
    if (!(err instanceof StoredPayloadIntegrityError)) throw err;
    log.warn(
      { docId: page.docId, err },
      'The log of a page is damaged, so its words count as typed',
    );
    return true;
  }
}
