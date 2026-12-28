import type { Node as PMNode } from '@tiptap/pm/model';
import { AddMarkStep, Transform } from '@tiptap/pm/transform';
import { alignTokens } from '../bridge/align-tokens.ts';
import {
  COMMENT_THREAD_MARK_NAME,
  findCommentThreadRanges,
} from '../extensions/comment-thread-mark.ts';
import { firstWhere, type Line, offsetAt, type Page, readPage } from './page-words.ts';
import { literalPassages, rewriteCeiling } from './passage-match.ts';

type Place = number | undefined;

interface Span {
  readonly start: number;
  readonly end: number;
}

function placesInOrder(before: readonly string[], after: readonly string[]): Place[] {
  const places: Place[] = [];
  let shift = 0;
  const keepUntil = (end: number) => {
    while (places.length < end) places.push(places.length + shift);
  };
  for (const { baseStart, baseEnd, sideEnd } of alignTokens(before, after)) {
    keepUntil(baseStart);
    while (places.length < baseEnd) places.push(undefined);
    shift = sideEnd - baseEnd;
  }
  keepUntil(before.length);
  return places;
}

function standingOnce(lines: readonly Line[], part: 'text' | 'written' | 'label') {
  const byPart = Map.groupBy(lines, (line) => line[part]);
  return new Map(
    [...byPart].flatMap(([key, [line, ...more]]) => (more.length > 0 ? [] : [[key, line]])),
  );
}

function categoriesIn({ lines }: Page) {
  return lines.map(({ label }) => label).filter((label, i) => label === lines[i - 1]?.label);
}

function placesOfWords(was: Page, now: Page) {
  const matchedLines = new Map<number, number>();
  const [before, after] = [was, now].map(({ words }) => words.map(({ key }) => key));
  const fromTheEnd = placesInOrder([...before].reverse(), [...after].reverse()).reverse();
  const places = placesInOrder(before, after).map((place, k) => {
    const other = fromTheEnd[k];
    return other !== undefined && place === after.length - 1 - other ? place : undefined;
  });
  const labelsNow = standingOnce(now.lines, 'label');
  const categories = new Set([was, now].flatMap(categoriesIn));
  for (const part of ['text', 'written'] as const) {
    const linesNow = standingOnce(now.lines, part);
    for (const [line, { label, first, end }] of standingOnce(was.lines, part)) {
      const there = linesNow.get(line);
      const isFact = label !== undefined && !labelsNow.has(label) && !categories.has(label);
      if (there === undefined || isFact) continue;
      matchedLines.set(was.words[first].line, now.words[there.first].line);
      for (let k = first; k < end; k += 1) places[k] = there.first + k - first;
    }
  }
  return { places, matchedLines };
}

function placeOutsideTheChange(before: string, after: string) {
  const shorter = Math.min(before.length, after.length);
  let ahead = 0;
  while (ahead < shorter && before[ahead] === after[ahead]) ahead += 1;
  let behind = 0;
  while (behind < shorter && before.at(-1 - behind) === after.at(-1 - behind)) behind += 1;
  const changeStart = Math.min(ahead, shorter - behind);
  const changeEnd = before.length - Math.min(behind, shorter - ahead);
  const shift = after.length - before.length;
  return ({ start, end }: Span): Span | undefined => {
    if (before === after || end <= changeStart) return { start, end };
    return start >= changeEnd ? { start: start + shift, end: end + shift } : undefined;
  };
}

function next(place: Place, step: 1 | -1): Place {
  return place === undefined ? undefined : place + step;
}

function cellAt(doc: PMNode, pos: number) {
  const at = doc.resolve(pos);
  for (let d = at.depth; d > 0; d -= 1)
    if (at.node(d).type.name === 'tableRow')
      return { column: at.index(d), width: at.node(d).childCount };
  return undefined;
}

function createFollower(was: Page, now: Page, before: PMNode, after: PMNode) {
  const { places, matchedLines } = placesOfWords(was, now);
  const lineOf = new Map([...matchedLines].map(([line, there]) => [there, line]));
  const outsideTheChange = placeOutsideTheChange(was.text, now.text);
  const lineAt = (place: Place) => (place === undefined ? undefined : now.words[place].line);

  const pairOf = (i: number, j: number) => i * now.lines.length + j;
  const shared = new Map<number, number>();
  for (const [k, { line, start, end }] of was.words.entries()) {
    const there = lineAt(places[k]);
    if (there === undefined) continue;
    const pair = pairOf(line, there);
    shared.set(pair, (shared.get(pair) ?? 0) + end - start);
  }
  for (const [pair, letters] of shared) {
    const line = was.lines[Math.floor(pair / now.lines.length)];
    const there = now.lines[pair % now.lines.length];
    const isLabelled = line.label !== undefined && there.text.startsWith(line.label);
    if (!isLabelled && letters * 2 < Math.min(line.letters, there.letters)) shared.delete(pair);
  }
  const kept = places.map((place, k) => {
    const there = lineAt(place);
    return there !== undefined && shared.has(pairOf(was.words[k].line, there)) ? place : undefined;
  });

  const lineOfThe = (find: 'find' | 'findLast', { first, end }: Line): Line | undefined => {
    const place = kept.slice(first, end)[find]((found) => found !== undefined);
    return place === undefined ? undefined : now.lines[now.words[place].line];
  };
  const wordsNow = (first: number, last: number) => {
    const line = was.lines[was.words[first].line];
    const lastLine = was.lines[was.words[last].line];
    const head =
      kept[first] ??
      (first === line.first ? lineOfThe('find', line)?.first : next(kept[first - 1], 1));
    const tail =
      kept[last] ??
      (last === lastLine.end - 1
        ? next(lineOfThe('findLast', lastLine)?.end, -1)
        : next(kept[last + 1], -1));
    return head !== undefined && tail !== undefined && head <= tail
      ? { head: now.words[head], tail: now.words[tail] }
      : undefined;
  };
  const edgeNow = (edge: number, wordEdge: number, wordEdgeNow: number) => {
    const shift = wordEdgeNow - wordEdge;
    const [from, to] = [Math.min(edge, wordEdge), Math.max(edge, wordEdge)];
    const isSame = was.text.slice(from, to) === now.text.slice(from + shift, to + shift);
    return isSame ? edge + shift : wordEdgeNow;
  };

  return (passage: Span): Span | undefined => {
    const { start, end } = passage;
    const first = firstWhere(was.words.length, (k) => was.words[k].end > start);
    const last = firstWhere(was.words.length, (k) => was.words[k].start >= end) - 1;
    const samePlace = outsideTheChange(passage);
    if (first > last || was.text === now.text) return samePlace;
    const line = was.words[first].line;
    const isOfAnotherLine = ({ start: at }: Span) => {
      const there = now.words[firstWhere(now.words.length, (k) => now.words[k].end > at)].line;
      return (lineOf.get(there) ?? line) !== line;
    };
    const exact = samePlace && !isOfAnotherLine(samePlace) ? samePlace : undefined;
    if (exact !== undefined && (line !== was.words[last].line || !matchedLines.has(line)))
      return exact;
    const found = wordsNow(first, last);
    if (found === undefined) return exact;
    const from = edgeNow(start, was.words[first].start, found.head.start);
    const to = edgeNow(end, was.words[last].end, found.tail.end);
    if (from >= to || to - from > rewriteCeiling(end - start)) return exact;

    const words = was.text.slice(start, end);
    const stretch = now.text.slice(from, to);
    const [match, ...more] = literalPassages(stretch, words, 2);
    if (match !== undefined && more.length === 0)
      return { start: from + match.start, end: from + match.end };
    if (exact !== undefined) return exact;
    if (
      !shared.has(pairOf(line, found.head.line)) ||
      !shared.has(pairOf(was.words[last].line, found.tail.line))
    )
      return undefined;
    const cell = cellAt(before, was.positions[start]);
    if (cell) {
      const head = cellAt(after, now.positions[from]);
      const tail = cellAt(after, now.positions[to - 1]);
      if (
        (head?.width === cell.width && head.column !== cell.column) ||
        (tail?.width === cell.width && tail.column !== cell.column)
      )
        return undefined;
    }
    return { start: from, end: to };
  };
}

export function carryCommentThreadMarks(before: PMNode, after: PMNode): PMNode {
  const markType = after.type.schema.marks[COMMENT_THREAD_MARK_NAME];
  const was = readPage(before);
  const now = readPage(after);
  const follow = createFollower(was, now, before, after);
  let page = after;
  for (const { threadId, from, to } of findCommentThreadRanges(before)) {
    const passage = { start: offsetAt(was, from), end: offsetAt(was, to) };
    if (passage.start === passage.end) continue;
    const place = follow(passage);
    if (place === undefined) continue;
    const start = now.positions[place.start];
    const end = now.positions[place.end - 1] + 1;
    page = new Transform(page).step(new AddMarkStep(start, end, markType.create({ threadId }))).doc;
  }
  return page;
}
