import type { Node as PMNode } from '@tiptap/pm/model';
import { AddMarkStep, Transform } from '@tiptap/pm/transform';
import { alignTokens } from '../bridge/align-tokens.ts';
import {
  COMMENT_THREAD_MARK_NAME,
  findCommentThreadRanges,
} from '../extensions/comment-thread-mark.ts';
import {
  firstWhere,
  type Line,
  offsetAt,
  type Page,
  readPage,
  textOf,
  type Word,
} from './page-words.ts';
import { literalPassages, rewriteCeiling } from './passage-match.ts';

const WORDS_NEARBY = 6;
const LONG_WORD = 8;
const LONG_QUOTE = 20;

type Place = number | undefined;

interface Span {
  readonly start: number;
  readonly end: number;
}

interface Found {
  readonly place: Span;
  readonly isItsOwn: boolean;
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

function standingOnce(lines: readonly Line[], part: 'text' | 'written') {
  const byPart = Map.groupBy(lines, (line) => line[part]);
  return new Map(
    [...byPart].flatMap(([key, [line, ...more]]) => (more.length > 0 ? [] : [[key, line]])),
  );
}

function categoriesIn({ lines }: Page) {
  return lines.map(({ label }) => label).filter((label, i) => label === lines[i - 1]?.label);
}

function placesOfWords(was: Page, now: Page, doc: PMNode) {
  const matchedLines = new Map<number, number>();
  const [before, after] = [was, now].map(({ words }) => words.map(({ key }) => key));
  const fromTheEnd = placesInOrder([...before].reverse(), [...after].reverse()).reverse();
  const places = placesInOrder(before, after).map((place, k) => {
    const other = fromTheEnd[k];
    return other !== undefined && place === after.length - 1 - other ? place : undefined;
  });
  const [labelsBefore, labelsNow] = [was, now].map(({ lines }) =>
    Map.groupBy(lines, (line) => line.label),
  );
  const categories = new Set([was, now].flatMap(categoriesIn));
  for (const part of ['text', 'written'] as const) {
    const linesNow = standingOnce(now.lines, part);
    const linesBefore = standingOnce(was.lines, part);
    let lastField: number | undefined;
    for (const [i, line] of was.lines.entries()) {
      const { label, first, end } = line;
      const count = labelsNow.get(label)?.length;
      let there = linesBefore.has(line[part]) ? linesNow.get(line[part]) : undefined;
      if (label !== undefined && count !== 1 && !categories.has(label)) {
        if (part !== 'written' || labelsBefore.get(label)?.length !== count) continue;
        const previous = matchedLines.get(i - 1);
        if (previous === undefined) continue;
        const prior = doc.resolve(was.positions[was.words[first - 1].start]);
        if (lastField !== i - 1 && prior.parent.type.name !== 'heading') continue;
        there = now.lines[previous + 1];
        if (there?.written !== line.written) continue;
        lastField = i;
      }
      if (!there) continue;
      matchedLines.set(i, now.words[there.first].line);
      for (let k = first; k < end; k += 1) places[k] = there.first + k - first;
    }
  }
  const repeated = (label: string) =>
    [labelsBefore, labelsNow].some((labels) => (labels.get(label)?.length ?? 0) > 1);
  return { places, matchedLines, repeated };
}

function unchangedEdges(before: string, after: string) {
  const shorter = Math.min(before.length, after.length);
  let ahead = 0;
  while (ahead < shorter && before[ahead] === after[ahead]) ahead += 1;
  let behind = 0;
  while (behind < shorter && before.at(-1 - behind) === after.at(-1 - behind)) behind += 1;
  const changeStart = Math.min(ahead, shorter - behind);
  const changeEnd = before.length - Math.min(behind, shorter - ahead);
  const shift = after.length - before.length;
  const outsideTheChange = ({ start, end }: Span): Span | undefined => {
    if (before === after || end <= changeStart) return { start, end };
    return start >= changeEnd ? { start: start + shift, end: end + shift } : undefined;
  };
  return { outsideTheChange, ahead };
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

function keysOf(words: readonly Word[]) {
  return new Set(words.map(({ key }) => key));
}

function wordsNearby({ words }: Page, first: number, last: number) {
  const nearby = [
    ...words.slice(Math.max(0, first - WORDS_NEARBY), first),
    ...words.slice(last + 1, last + 1 + WORDS_NEARBY),
  ].filter(
    ({ key, sentence }) =>
      sentence >= words[first].sentence &&
      sentence <= words[last].sentence &&
      /[\p{L}\p{N}]/u.test(key),
  );
  return [...keysOf(nearby)];
}

function sentencesFrom({ words }: Page, from: number, to: number) {
  const first = firstWhere(words.length, (k) => words[k].sentence >= from);
  const end = firstWhere(words.length, (k) => words[k].sentence > to);
  return words.slice(first, end);
}

function createFollower(was: Page, now: Page, before: PMNode, after: PMNode) {
  const { places, matchedLines, repeated } = placesOfWords(was, now, before);
  const lineOf = new Map([...matchedLines].map(([line, there]) => [there, line]));
  const { outsideTheChange, ahead } = unchangedEdges(was.text, now.text);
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

  const lineOfThe = (find: 'find' | 'findLast', { first, end }: Line, aligned = kept) => {
    const place = aligned.slice(first, end)[find]((found) => found !== undefined);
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
  const unchangedSpan = (first: number, last: number, { start, end }: Span): Span | undefined => {
    const line = was.words[first].line;
    const original = was.lines[line];
    if (line !== was.words[last].line || cellAt(before, was.positions[start])) return undefined;
    if (original.label && repeated(original.label)) return undefined;
    for (let k = first; k <= last; k += 1) {
      const place = kept[k];
      if (place === undefined) continue;
      const word = now.words[place];
      if ((lineOf.get(word.line) ?? line) !== line) return undefined;
      const shift = word.start - was.words[k].start;
      return { start: start + shift, end: end + shift };
    }
    if (end <= ahead && matchedLines.get(line - 1) === line - 1) {
      const [block, blockAbove] = [original.first, original.first - 1].map(
        (k) => before.resolve(was.positions[was.words[k].start]).parent,
      );
      if (block.type.spec.code && block === blockAbove) {
        const previous = was.lines[line - 1].written.replaceAll(' ', '');
        const fromEnd = now.lines.at(line - 1 - was.lines.length);
        if (fromEnd?.written.replaceAll(' ', '').endsWith(previous)) return undefined;
        return { start, end };
      }
    }
    const there = lineOfThe('find', original, places);
    if (!there || there !== lineOfThe('findLast', original, places)) return undefined;
    if (lineOf.has(now.words[there.first].line)) return undefined;
    const sorted = (line: Line) => line.written.split(' ').sort().join(' ');
    if (original.letters !== there.letters || sorted(original) !== sorted(there)) return undefined;
    return { start: now.words[there.first].start, end: now.words[there.end - 1].end };
  };
  const [standing, standingNow] = [was, now].map(({ words }) =>
    Map.groupBy(words.keys(), (k) => words[k].key),
  );
  const [copies, copiesNow] = [was, now].map(({ words }) =>
    Map.groupBy(Map.groupBy(words, ({ sentence }) => sentence).values(), textOf),
  );
  const goneSentences = [...copies].flatMap(([text, [sentence, ...more]]) =>
    more.length < (copiesNow.get(text)?.length ?? 0) ? [] : [keysOf(sentence)],
  );
  const unchanged = [...matchedLines].sort(([a], [b]) => a - b);
  const isInItsPlace = (word: Word, there: Word) => {
    const next = firstWhere(unchanged.length, (k) => unchanged[k][0] > word.line);
    const [above, below] = [unchanged[next - 1], unchanged[next]];
    const [line, lineNow] = [was.lines[word.line], now.lines[there.line]];
    const linesAdded = there.line - word.line;
    const sentencesAdded = there.sentence - word.sentence;
    return (
      linesAdded === (above ? above[1] - above[0] : 0) &&
      linesAdded === (below ? below[1] - below[0] : now.lines.length - was.lines.length) &&
      sentencesAdded === now.words[lineNow.first].sentence - was.words[line.first].sentence &&
      sentencesAdded === now.words[lineNow.end - 1].sentence - was.words[line.end - 1].sentence
    );
  };
  const sentenceAround = (first: number, last: number, head: number) => {
    const nearby = wordsNearby(now, head, head + last - first);
    const weigh = (words: readonly string[]) =>
      words.reduce((sum, { length }) => sum + Math.min(length, LONG_WORD) ** 2, 0);
    const weightFrom = (old: ReadonlySet<string>) => weigh(nearby.filter((word) => old.has(word)));
    const own = sentencesFrom(was, was.words[first].sentence, was.words[last].sentence);
    const [weight, fromItsOwn] = [weigh(nearby), weightFrom(keysOf(own))];
    const most = goneSentences.reduce((max, old) => Math.max(max, weightFrom(old)), 0);
    const isFromAnother = (share: number) => most > fromItsOwn && most >= weight * share;
    const isStillAlone = nearby.length === 0 && wordsNearby(was, first, last).length === 0;
    const isItsOwn =
      isStillAlone ||
      fromItsOwn * 3 > weight ||
      (most * 3 < weight && isInItsPlace(was.words[first], now.words[head]));
    return { isItsOwn, isAnother: isFromAnother(0.8), isMostlyAnother: isFromAnother(0.5) };
  };
  const onlyPlaceLeft = ({ start, end }: Span, first: number, last: number): Found | undefined => {
    if (first > last || cellAt(before, was.positions[start])) return undefined;
    const { label } = was.lines[was.words[first].line];
    if (label && repeated(label)) return undefined;
    const quoted = was.words.slice(first, last + 1);
    const placesIn = ({ words }: Page, places: ReadonlyMap<string, readonly number[]>) =>
      (places.get(quoted[0].key) ?? []).filter((at) =>
        quoted.every(({ key }, i) => words[at + i]?.key === key),
      );
    const [head, ...more] = placesIn(now, standingNow);
    if (head === undefined || more.length > 0 || placesIn(was, standing).length > 1)
      return undefined;
    const tail = head + last - first;
    const [from, to] = [now.words[head], now.words[tail]];
    if (from.line !== to.line || cellAt(after, now.positions[from.start])) return undefined;
    const beside = ({ words }: Page, k: number, line: number) =>
      words[k]?.line === line ? words[k].key : undefined;
    const isBesideTheSame = [
      [first - 1, head - 1],
      [last + 1, tail + 1],
    ].some(([k, there]) => {
      const word = beside(was, k, was.words[first].line);
      return word !== undefined && word === beside(now, there, from.line);
    });
    const quoteStart = Math.max(start, was.words[first].start);
    const quoteEnd = Math.min(end, was.words[last].end);
    const sentence = sentenceAround(first, last, head);
    const isLong = quoteEnd - quoteStart >= LONG_QUOTE;
    const isItsOwn = isBesideTheSame && !sentence.isAnother && (sentence.isItsOwn || isLong);
    if (!isItsOwn && sentence.isMostlyAnother) return undefined;
    return {
      place: {
        start: from.start + quoteStart - was.words[first].start,
        end: to.end + quoteEnd - was.words[last].end,
      },
      isItsOwn,
    };
  };
  const edgeNow = (edge: number, wordEdge: number, wordEdgeNow: number) => {
    const shift = wordEdgeNow - wordEdge;
    const [from, to] = [Math.min(edge, wordEdge), Math.max(edge, wordEdge)];
    const isSame = was.text.slice(from, to) === now.text.slice(from + shift, to + shift);
    return isSame ? edge + shift : wordEdgeNow;
  };

  const follow = (passage: Span, first: number, last: number): Span | undefined => {
    const { start, end } = passage;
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
    const span = found
      ? {
          start: edgeNow(start, was.words[first].start, found.head.start),
          end: edgeNow(end, was.words[last].end, found.tail.end),
        }
      : unchangedSpan(first, last, passage);
    if (!span) return exact;
    const { start: from, end: to } = span;
    if (from < 0 || from >= to || (found && to - from > rewriteCeiling(end - start))) return exact;

    const words = was.text.slice(start, end);
    const stretch = now.text.slice(from, to);
    const [match, ...more] = literalPassages(stretch, words, 2);
    if (match !== undefined && more.length === 0) {
      const hit = { start: from + match.start, end: from + match.end };
      if (!found) {
        const head = firstWhere(now.words.length, (k) => now.words[k].end > hit.start);
        const tail = now.words[head + last - first];
        if (!tail || now.words[head].line !== tail.line) return exact;
        if (now.words[head].key !== was.words[first].key || tail.key !== was.words[last].key)
          return exact;
        if (now.words[head].start - hit.start !== was.words[first].start - start) return exact;
        if (tail.end - hit.end !== was.words[last].end - end) return exact;
        if (cellAt(after, now.positions[hit.start])) return exact;
      }
      return hit;
    }
    if (found === undefined || exact !== undefined) return exact;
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

  return (passage: Span): Found | undefined => {
    const first = firstWhere(was.words.length, (k) => was.words[k].end > passage.start);
    const last = firstWhere(was.words.length, (k) => was.words[k].start >= passage.end) - 1;
    const place = follow(passage, first, last);
    return place ? { place, isItsOwn: true } : onlyPlaceLeft(passage, first, last);
  };
}

function linesApart({ words }: Page, one: Span, other: Span): number {
  const [line, otherLine] = [one, other].map(
    ({ start }) => words[firstWhere(words.length - 1, (k) => words[k].end > start)].line,
  );
  return Math.abs(line - otherLine);
}

export function carryCommentThreadMarks(before: PMNode, after: PMNode): PMNode {
  const markType = after.type.schema.marks[COMMENT_THREAD_MARK_NAME];
  const was = readPage(before);
  const now = readPage(after);
  const follow = createFollower(was, now, before, after);
  const pieces = findCommentThreadRanges(before).flatMap(({ threadId, from, to }) => {
    const passage = { start: offsetAt(was, from), end: offsetAt(was, to) };
    const found = passage.start < passage.end ? follow(passage) : undefined;
    return found ? [{ threadId, passage, ...found }] : [];
  });
  const isBesideItsOwn = ({ threadId, passage, place }: (typeof pieces)[number]) =>
    pieces.some(
      (other) =>
        other.threadId === threadId &&
        other.isItsOwn &&
        place.start < other.place.start === passage.start < other.passage.start &&
        linesApart(now, place, other.place) <= linesApart(was, passage, other.passage),
    );
  let page = after;
  for (const piece of pieces) {
    if (!piece.isItsOwn && !isBesideItsOwn(piece)) continue;
    const { threadId, place } = piece;
    const start = now.positions[place.start];
    const end = now.positions[place.end - 1] + 1;
    page = new Transform(page).step(new AddMarkStep(start, end, markType.create({ threadId }))).doc;
  }
  return page;
}
