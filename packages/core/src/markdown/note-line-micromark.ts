import type { Code, Construct, Extension, State } from 'micromark-util-types';
import type { Processor } from 'unified';
import { restoreFromMdxString } from './autolink-void-html-guard.ts';
import { BACKSLASH_ESCAPE_PUA_MARK } from './backslash-escape-guard.ts';
import { detailsLineSyntax } from './details-line-micromark.ts';
import {
  CONTAINER_PREFIX_RE,
  findCode,
  findDoubleDollarRegions,
  isInsideFence,
  PARAGRAPH_INTERRUPTER_RE,
  regionAt,
  type SortedRegions,
} from './fence-regions.ts';
import { canStandInText, isPercentInWords } from './hidden-notes.ts';
import { markdownDestinationScanner } from './inline-link.ts';

const LEFT_SQUARE_BRACKET = 91;
const PERCENT = 37;
const DASH = 45;
const BACKSLASH = 92;
const OPENING_ANGLE = 60;
const GUARDED_OPENING_ANGLE = 0xe000;
const MARK_STARTS = [PERCENT, DASH, BACKSLASH, OPENING_ANGLE, GUARDED_OPENING_ANGLE];

const LINE = /([^\r\n]*)(?:\r\n?|\n)?/y;
const HTML_MARK_OR_BLANK_LINE = /<!--|--!?>|\n[ \t\r]*\n|\r[ \t]*\r/g;
const LINE_START = /(?:^|[\r\n]) {0,3}$/;
const QUOTE_PREFIX = /^[ \t>]+/;
const STARTS_IN_QUOTE = /^ {0,3}>/;
const ROW_OR_HEADING = /^[ \t>]*(?:\||#{1,6}[ \t])/;
const ONLY_TAG = /^<\/?[A-Za-z][^<>]*>$/;
export const PERCENT_MARK = /(?<!%)%%(?=%?(?!%))/g;
const ONLY_PERCENT_MARK = /^ {0,3}%%[ \t]*$/;
const ONLY_HTML_START = /^ {0,3}<!--[ \t]*$/;
const HTML_END_ALONE = /[\r\n] {0,3}\\?-->$/;
const HTML_LINE = /^ {0,3}<(?!\/?(?:details|summary)\b)\/?[a-z]/;
const HTML_RIGHT_BELOW = new RegExp(`^[ \\t]*(?:\\r\\n?|\\n)${HTML_LINE.source.slice(1)}`);
const LIST_MARKER = /^ {0,3}(?:[-+*]|\d{1,9}[.)])[ \t]+/;
const WIKI_LINK = /\[\[[^[\]\r\n]+\]\]/g;
const LINK_ADDRESS_START = /\]\(/g;
const REST_IS_BLANK = /[ \t]*(?:[\r\n]|$)/y;
const NEXT_WORDS = /^([ \t]*)[^ \t\r\n]/gm;
const DEFINITION_START = /^ {0,3}\[[^\]\r\n]+\]:/;

export type PairOf<T> = readonly [open: T, close: T];

export interface NotesAmong<T> {
  readonly notes: readonly PairOf<T>[];
  readonly marks: ReadonlySet<T>;
  readonly isClearBesideAmounts: boolean;
}

export function pairsInOrder<T>(marks: readonly T[]): PairOf<T>[] {
  return marks.flatMap((open, at) =>
    at % 2 === 0 && at + 1 < marks.length ? [[open, marks[at + 1]] as const] : [],
  );
}

export function notesAmong<T>(
  marks: readonly T[],
  isAmount: (mark: T) => boolean,
  canStand: (mark: T, opens: boolean) => boolean,
  isRight: (pairs: readonly PairOf<T>[]) => boolean = () => true,
  isStray: (mark: T) => boolean = () => false,
): NotesAmong<T> | undefined {
  const stands = (at: number, opens: boolean) =>
    canStand(marks[at], opens) || (opens && isAmount(marks[at]));
  const inMarks = ([open, close]: PairOf<number>) => [marks[open], marks[close]] as const;
  const fits = (reading: readonly number[], allowed = 0) =>
    reading.length > 0 &&
    reading.length % 2 === 0 &&
    reading.filter((at, nth) => !stands(at, nth % 2 === 0)).length <= allowed &&
    isRight(pairsInOrder(reading).map(inMarks));
  const everyMark = [...marks.keys()];
  const endOfOrder = everyMark.findIndex((at) => !stands(at, at % 2 === 0));
  const startOfOrder = everyMark.findLastIndex((at) => !stands(at, at % 2 === 1));
  const fitsWithout = everyMark.filter(
    (at) => at >= startOfOrder && (endOfOrder === -1 || at <= endOfOrder),
  );
  const oneTooMany =
    fitsWithout.findLast((at) => isStray(marks[at])) ??
    fitsWithout.findLast((at) => isAmount(marks[at]));
  let isOpen = false;
  const endedByAmounts = everyMark.filter((at) => {
    if (isAmount(marks[at]) && !isOpen) return false;
    isOpen = !isOpen && canStand(marks[at], true);
    return true;
  });
  const withoutAmounts = everyMark.filter((at) => !isAmount(marks[at]));
  const besideAmounts = [endedByAmounts, withoutAmounts].filter((reading) => fits(reading));
  const isClearBesideAmounts = besideAmounts.length > 0;
  const inOrder =
    [everyMark, everyMark.filter((at) => at !== oneTooMany)].find((reading) => fits(reading)) ??
    (isClearBesideAmounts && fits(everyMark, 1) ? everyMark : undefined);
  const readings = inOrder ? [inOrder, ...besideAmounts] : besideAmounts;
  const [reading] = readings;
  if (reading === undefined) return undefined;
  const notes: [open: number, close: number][] = [];
  for (const [open, close] of readings.flatMap(pairsInOrder).sort((a, b) => a[0] - b[0])) {
    const last = notes.at(-1);
    if (last && open <= last[1]) last[1] = Math.max(last[1], close);
    else notes.push([open, close]);
  }
  return {
    notes: notes.map(inMarks),
    marks: new Set(reading.map((at) => marks[at])),
    isClearBesideAmounts,
  };
}

interface HtmlNotes {
  readonly notes: SortedRegions;
  readonly overBlankLines: readonly NoteRange[];
}

function htmlNotesIn(source: string, isInCode: (at: number) => boolean): HtmlNotes {
  const notes: [number, number][] = [];
  const overBlankLines: NoteRange[] = [];
  let start: number | undefined;
  let startOfLine: number | undefined;
  let startInWords: number | undefined;
  for (const { 0: found, index } of source.matchAll(HTML_MARK_OR_BLANK_LINE)) {
    if (found.trim() === '') {
      if (startOfLine === undefined) startInWords ??= start;
      start = startOfLine;
    } else if (isInCode(index)) continue;
    else if (found === '<!--') {
      start ??= index;
      if (LINE_START.test(source.slice(Math.max(0, index - 4), index))) startOfLine ??= index;
    } else {
      const end = index + found.length;
      if (start !== undefined) notes.push([start, end]);
      if (startInWords !== undefined) overBlankLines.push([startInWords, end]);
      start = startOfLine = startInWords = undefined;
    }
  }
  return { notes: notes as SortedRegions, overBlankLines };
}

function linkAddressesIn(source: string): SortedRegions {
  const linkAt = markdownDestinationScanner(source);
  return Array.from(source.matchAll(LINK_ADDRESS_START), ({ index }) => {
    const start = index + 2;
    return [start, start + (linkAt(index, start)?.hrefRaw.length ?? 0)];
  }) as SortedRegions;
}

function isBlankFrom(source: string, at: number): boolean {
  REST_IS_BLANK.lastIndex = at;
  return REST_IS_BLANK.test(source);
}

function marginOfNextWords(source: string, at: number): number {
  NEXT_WORDS.lastIndex = at;
  return NEXT_WORDS.exec(source)?.[1].length ?? 0;
}

function endsAlone(source: string, start: number, end: number): boolean {
  return HTML_END_ALONE.test(source.slice(start, end)) && isBlankFrom(source, end);
}

function staysInText(source: string, start: number, end: number): boolean {
  const lines = source.slice(start, end).split(/\r\n?|\n/);
  return lines.every((line) => line.trim() !== '' && !PARAGRAPH_INTERRUPTER_RE.test(line.trim()));
}

function isEscaped(text: string, at: number): boolean {
  let start = at;
  while (text[start - 1] === '\\') start -= 1;
  return (at - start) % 2 === 1;
}

interface PercentMark {
  readonly kind:
    | 'alone'
    | 'title'
    | 'title before an amount'
    | 'end'
    | 'in words'
    | 'in front of a word'
    | 'amount'
    | 'alone in a block'
    | 'last in a block'
    | 'title in a block';
  readonly line: number;
  readonly at: number;
  readonly block: number;
}

interface MarkInWords extends PercentMark {
  readonly kind: 'title' | 'end' | 'title in a block' | 'in words';
  readonly isSign: boolean;
  readonly opens: boolean;
  readonly closes: boolean;
  readonly endsLine: boolean;
}

function notesInParagraph(paragraph: readonly MarkInWords[]): NotesAmong<MarkInWords> | undefined {
  return notesAmong(
    paragraph,
    ({ isSign }) => isSign,
    (mark, opens) => (opens ? mark.opens : mark.closes),
  );
}

function opensBelow(paragraph: readonly MarkInWords[]): MarkInWords | undefined {
  const last = paragraph.at(-1);
  const isLeft = last?.kind === 'title' && last.opens && paragraph.length % 2 === 1;
  return isLeft && notesInParagraph(paragraph.slice(0, -1)) ? last : undefined;
}

function stretchesBetweenMarks(paragraph: readonly MarkInWords[]): NoteRange[] {
  const found = notesInParagraph(paragraph);
  if (found) return found.notes.map(([open, close]) => [open.at, close.at + 2]);
  const marks = paragraph.filter(({ isSign }) => !isSign);
  const isEven = marks.length % 2 === 0;
  const pairs = isEven ? pairsInOrder(marks) : [[paragraph[0], paragraph[paragraph.length - 1]]];
  return pairs.map(([open, close]) => [open.at, close.at + 2]);
}

function unpairedIn(paragraph: readonly MarkInWords[], isInNote: boolean): MarkInWords[] {
  const found = notesInParagraph(paragraph);
  if (found && (!isInNote || found.isClearBesideAmounts)) {
    const below = isInNote ? undefined : opensBelow(paragraph);
    return below ? [below] : [];
  }
  const marks = paragraph.filter(({ isSign }) => !isSign);
  if (marks.length === 0) return [];
  const [first] = marks;
  const last = marks[marks.length - 1];
  if (marks.length % 2 === 0) {
    const between = marks.slice(1, -1);
    const isClearBetween = between.length === 0 || notesInParagraph(between) !== undefined;
    const endsAndBegins = first.closes && !first.opens && last.kind === 'title';
    return endsAndBegins && isClearBetween ? [first, last] : [];
  }
  const isLastInWords = last.kind === 'in words' || last.kind === 'title in a block';
  return [first.kind === 'end' && (isInNote || isLastInWords) ? first : last];
}

interface NoteBesideWords {
  readonly first: PercentMark;
  readonly last: PercentMark;
  readonly above: NoteBesideWords | undefined;
}

interface Pairing {
  readonly leftOver: number;
  readonly first?: PercentMark | undefined;
  readonly note?: NoteBesideWords | undefined;
}

interface PairingsUpTo {
  readonly outside?: Pairing | undefined;
  readonly inNote?: Pairing | undefined;
  readonly inTitledNote?: Pairing | undefined;
}

interface MarkCosts {
  readonly leftOutside: number;
  readonly leftInNote: number;
  readonly endsNote: number;
  readonly endsTitledNote: number;
  readonly endsBlockNote: number;
  readonly opens?: 'note' | 'titled note' | 'block note';
  readonly toOpen?: number;
}

const NEVER = Number.POSITIVE_INFINITY;
const ONLY_IF_ALL_ELSE_FAILS = 2 ** 30;
const ENDS_NOTHING = { endsNote: NEVER, endsTitledNote: NEVER, endsBlockNote: NEVER };
const ENDS_ANY_NOTE = { endsNote: 0, endsTitledNote: 0, endsBlockNote: 0 };
const COSTS: Readonly<Record<PercentMark['kind'], MarkCosts>> = {
  alone: {
    ...ENDS_ANY_NOTE,
    leftOutside: ONLY_IF_ALL_ELSE_FAILS,
    leftInNote: NEVER,
    opens: 'note',
  },
  title: {
    ...ENDS_NOTHING,
    leftOutside: 4,
    leftInNote: 8,
    endsNote: 5,
    endsTitledNote: 6,
    opens: 'titled note',
  },
  'title before an amount': {
    ...ENDS_NOTHING,
    leftOutside: 0,
    leftInNote: 0.01,
    opens: 'titled note',
    toOpen: 3,
  },
  end: { ...ENDS_ANY_NOTE, leftOutside: 3.5, leftInNote: 8 },
  'in words': { leftOutside: 0, leftInNote: 3, endsNote: 1, endsTitledNote: 1, endsBlockNote: 0 },
  'in front of a word': {
    leftOutside: 0,
    leftInNote: 3.5,
    endsNote: 1.5,
    endsTitledNote: 1.5,
    endsBlockNote: 1.5,
  },
  amount: {
    leftOutside: 0,
    leftInNote: 0.01,
    endsNote: 2.5,
    endsTitledNote: 2.5,
    endsBlockNote: 2.5,
  },
  'title in a block': {
    ...ENDS_NOTHING,
    leftOutside: 5,
    leftInNote: 5,
    endsBlockNote: 4,
    opens: 'block note',
  },
  'alone in a block': {
    ...ENDS_NOTHING,
    leftOutside: 5,
    leftInNote: 5,
    endsBlockNote: 0,
    opens: 'block note',
  },
  'last in a block': { ...ENDS_ANY_NOTE, leftOutside: 3, leftInNote: 2, opens: 'block note' },
};

function leastLeftOver(...pairings: (Pairing | undefined)[]): Pairing | undefined {
  let least: Pairing | undefined;
  for (const pairing of pairings)
    if (pairing && pairing.leftOver < (least?.leftOver ?? NEVER)) least = pairing;
  return least;
}

function withMore(pairing: Pairing | undefined, cost: number, first = pairing?.first) {
  return pairing && { ...pairing, leftOver: pairing.leftOver + cost, first };
}

function endedBy(pairing: Pairing | undefined, last: PercentMark, cost: number) {
  if (pairing?.first === undefined) return undefined;
  const { first, note: above } = pairing;
  const isOnOwnLines = first.kind === 'alone' && /^(?:alone|last in a block)$/.test(last.kind);
  const note = isOnOwnLines ? above : { first, last, above };
  return { leftOver: pairing.leftOver + cost, note };
}

function notesBesideWordsIn(marks: readonly PercentMark[]): NoteBesideWords[] {
  let upTo: PairingsUpTo = { outside: { leftOver: 0 } };
  let withBlockNote: PairingsUpTo = {};
  let block = 0;
  for (const mark of marks) {
    const costs = COSTS[mark.kind];
    const { opens, toOpen = 0, leftInNote, endsBlockNote } = costs;
    if (mark.block !== block) withBlockNote = {};
    block = mark.block;
    const { outside, inNote, inTitledNote } = upTo;
    const opened = withMore(outside, toOpen, mark);
    const opensBlockNote = opens === 'block note';
    upTo = {
      outside: leastLeftOver(
        endedBy(withBlockNote.outside, mark, endsBlockNote),
        endedBy(inNote, mark, costs.endsNote),
        endedBy(inTitledNote, mark, costs.endsTitledNote),
        withMore(outside, costs.leftOutside),
      ),
      inNote: leastLeftOver(
        opens === 'note' ? opened : undefined,
        withMore(withBlockNote.inNote, endsBlockNote),
        withMore(inNote, leftInNote),
      ),
      inTitledNote: leastLeftOver(
        opens === 'titled note' ? opened : undefined,
        withMore(withBlockNote.inTitledNote, endsBlockNote),
        withMore(inTitledNote, leftInNote),
      ),
    };
    withBlockNote = {
      outside: leastLeftOver(
        opensBlockNote ? opened : undefined,
        withMore(withBlockNote.outside, leftInNote),
      ),
      inNote: leastLeftOver(
        opensBlockNote ? inNote : undefined,
        withMore(withBlockNote.inNote, leftInNote),
      ),
      inTitledNote: leastLeftOver(
        opensBlockNote ? inTitledNote : undefined,
        withMore(withBlockNote.inTitledNote, leftInNote),
      ),
    };
  }
  const end = leastLeftOver(
    upTo.outside,
    withMore(upTo.inTitledNote, COSTS.title.leftOutside),
    withMore(upTo.inNote, COSTS.alone.leftOutside),
  );
  const notes: NoteBesideWords[] = [];
  for (let note = end?.note; note; note = note.above) notes.push(note);
  return notes.reverse();
}

function notesInOrder(marks: readonly PercentMark[], source: string): NoteRange[] {
  const notes: NoteRange[] = [];
  let first: PercentMark | undefined;
  for (const [nth, mark] of marks.entries()) {
    const { opens, toOpen, leftOutside } = COSTS[mark.kind];
    const isStrayInBlock = first?.block === 0 && /^(?:alone|last) in a block$/.test(mark.kind);
    const next = mark.kind === 'amount' ? marks[nth + 1] : undefined;
    const isRightAboveEnd =
      next?.kind === 'alone' && source.slice(mark.at + 2, next.at).trim() === '';
    if (toOpen !== undefined || isStrayInBlock || isRightAboveEnd) continue;
    if (first !== undefined) {
      if (mark.kind === 'title in a block' && first.block !== mark.block) return [];
      notes.push([first.at, mark.at + 2]);
      first = undefined;
    } else if (opens) first = mark;
    else if (leftOutside > 0) return [];
  }
  return first === undefined ? notes : [];
}

function notesOnOwnLines(marks: readonly PercentMark[]): NoteRange[] {
  const notes: NoteRange[] = [];
  let start: number | undefined;
  for (const { kind, at } of marks) {
    if (start === undefined) start = kind === 'alone' ? at : undefined;
    else if (kind === 'alone' || kind === 'last in a block') {
      notes.push([start, at + 2]);
      start = undefined;
    }
  }
  return notes;
}

export interface NoteMarks {
  readonly noteLines: ReadonlySet<number>;
  readonly openingLines: ReadonlySet<number>;
  readonly pairedWithWords: ReadonlySet<number>;
  readonly notesBesideWords: readonly { readonly start: number; readonly end: number }[];
  readonly notesInOrder: readonly { readonly start: number; readonly end: number }[];
  readonly amounts: readonly { readonly start: number; readonly end: number }[];
  readonly noteAt: (offset: number | undefined) => NoteRange | undefined;
  readonly noteInWordsAt: (offset: number | undefined) => NoteRange | undefined;
}

type NoteRange = readonly [start: number, end: number];

function noteFinder(notes: readonly NoteRange[]): NoteMarks['noteAt'] {
  const apart: [number, number][] = [];
  for (const [start, end] of notes.toSorted((a, b) => a[0] - b[0])) {
    const last = apart.at(-1);
    if (last && start < last[1]) last[1] = Math.max(last[1], end);
    else apart.push([start, end]);
  }
  return (offset = -1) => regionAt(offset, apart as SortedRegions);
}

declare module 'vfile' {
  interface DataMap {
    noteMarks: NoteMarks;
  }
}

export function noteMarksOf(document: string): NoteMarks {
  const noteLines = new Set<number>();
  const openingLines = new Set<number>();
  if (!document.includes('%%') && !document.includes('!--'))
    return {
      noteLines,
      openingLines,
      pairedWithWords: noteLines,
      notesBesideWords: [],
      notesInOrder: [],
      amounts: [],
      noteAt: noteFinder([]),
      noteInWordsAt: noteFinder([]),
    };
  const source = restoreFromMdxString(document);
  const regionsOf = (pattern: RegExp) =>
    Array.from(source.matchAll(pattern), ({ 0: found, index }) => [
      index,
      index + found.length,
    ]) as SortedRegions;
  const wikiLinks = regionsOf(WIKI_LINK);
  const addresses = linkAddressesIn(source);
  const code = [...findCode(source), wikiLinks];
  const formulas = findDoubleDollarRegions(source, code[1] ?? wikiLinks);
  const isInFormulaOrAddress = (at: number) =>
    isInsideFence(at, formulas) || isInsideFence(at, addresses);
  const isInCode = (at: number) =>
    source[at - 1] === BACKSLASH_ESCAPE_PUA_MARK ||
    code.some((regions) => isInsideFence(at, regions));
  const { notes: htmlNotes, overBlankLines } = htmlNotesIn(source, isInCode);
  const htmlEnds = new Map(htmlNotes);

  const marks: PercentMark[] = [];
  let isInNote = false;
  let blockWithOpenNote = 0;
  const addMark = (mark: PercentMark) => {
    const { opens } = COSTS[mark.kind];
    const isInBlockNote = mark.block === blockWithOpenNote;
    if (opens === 'block note')
      blockWithOpenNote = isInBlockNote && mark.kind !== 'title in a block' ? 0 : mark.block;
    else {
      if (isInBlockNote) blockWithOpenNote = 0;
      isInNote = opens === 'titled note' || (opens === 'note' && !isInNote);
    }
    marks.push(mark);
  };
  const notesRightAbove: number[] = [];
  const blockHtmlNotes = new Set<number>();
  let blockNoteEnd = 0;
  let startsBlock = true;
  let isInHtml = false;
  let paragraph: MarkInWords[] = [];
  let isInQuote = false;
  const itemIndents: number[] = [];
  let block = 0;
  const amounts: { start: number; end: number }[] = [];
  const notesInWords: NoteRange[] = [];
  const endsOfNotesInWords: number[] = [];
  const notesInSentences: NoteRange[] = [];
  const endParagraph = () => {
    const found = notesInParagraph(paragraph);
    if (found && !isInNote && opensBelow(paragraph))
      for (const [open, close] of found.notes) notesInWords.push([open.at, close.at + 2]);
    for (const note of stretchesBetweenMarks(paragraph)) notesInSentences.push(note);
    const unpaired = unpairedIn(paragraph, isInNote);
    const endedByAmounts = new Set(
      found?.notes.flatMap(([open, close]) => (close.isSign ? [open] : [])),
    );
    for (const mark of paragraph) {
      const isUnused = found?.marks.has(mark) !== true;
      if (found && isUnused) amounts.push({ start: mark.at, end: mark.at + 2 });
      if (mark.kind === 'title' && endedByAmounts.has(mark))
        marks.push({ ...mark, kind: 'title before an amount' });
      else if (mark.isSign && mark.endsLine && isUnused) marks.push({ ...mark, kind: 'amount' });
      else if (unpaired.includes(mark) && (mark.kind !== 'in words' || !found))
        addMark(
          mark.kind === 'in words' && !mark.closes ? { ...mark, kind: 'in front of a word' } : mark,
        );
    }
    paragraph = [];
  };
  LINE.lastIndex = 0;
  for (let line = 1, at = 0; at < source.length; line += 1, at = LINE.lastIndex) {
    const text = LINE.exec(source)?.[1] ?? '';
    const margin = at + text.length - text.trimStart().length;
    const content = text.replace(CONTAINER_PREFIX_RE, '').trim();
    if (content !== '') while (margin - at < (itemIndents.at(-1) ?? 0)) itemIndents.pop();
    const isInItem = itemIndents.length > 0;
    const itemIndent = LIST_MARKER.exec(text)?.[0].length;
    if (itemIndent !== undefined) itemIndents.push(itemIndent);
    const isMark = ONLY_PERCENT_MARK.test(text) && !isInItem && !isInCode(margin);
    const isPercentLine =
      isMark && !isInsideFence(margin, htmlNotes) && !isInsideFence(margin, formulas);
    const isRowOrHeading = ROW_OR_HEADING.test(text);
    const wasInQuote = isInQuote;
    isInQuote = STARTS_IN_QUOTE.test(text);
    if (content !== '') block = isInQuote || itemIndents.length > 0 ? block || line : 0;
    if (
      content === '' ||
      isRowOrHeading ||
      (isInQuote && !wasInQuote) ||
      (document[at + text.indexOf(content)] === '<' && ONLY_TAG.test(content)) ||
      PARAGRAPH_INTERRUPTER_RE.test(text.replace(QUOTE_PREFIX, ''))
    ) {
      endParagraph();
    }
    const htmlEnd = htmlEnds.get(margin);
    if (DEFINITION_START.test(text)) for (const note of notesRightAbove) noteLines.add(note);
    if (htmlEnd === at + text.trimEnd().length) notesRightAbove.push(line);
    else notesRightAbove.length = 0;
    const firstMark = at + text.indexOf('%%');
    if (content === '%%' && !isInsideFence(firstMark, formulas)) {
      const asEnd = { line, at: firstMark, block, isSign: false, opens: false, closes: true };
      const end: MarkInWords = { ...asEnd, kind: 'end', endsLine: true };
      for (const note of stretchesBetweenMarks([...paragraph, end])) notesInSentences.push(note);
      const endsNoteInWords =
        !isInNote &&
        unpairedIn(paragraph, isInNote).some(
          (above) => above.block === 0 || above.block !== blockWithOpenNote,
        );
      if (endsNoteInWords) paragraph = [];
      endParagraph();
      const isInBlock = isInItem || text.trim() !== '%%';
      const isOutsideCode = !isInCode(firstMark) && !isInsideFence(firstMark, htmlNotes);
      if (endsNoteInWords) {
        endsOfNotesInWords.push(line);
        continue;
      }
      if (isPercentLine) addMark({ kind: 'alone', line, at: margin, block });
      else if (isInBlock && isOutsideCode) {
        const isLast =
          isBlankFrom(source, LINE.lastIndex) &&
          marginOfNextWords(source, LINE.lastIndex) < (itemIndents.at(-1) ?? NEVER);
        addMark({
          kind: isLast ? 'last in a block' : 'alone in a block',
          line,
          at: firstMark,
          block,
        });
      }
    } else {
      const startsAlone = ONLY_HTML_START.test(text);
      isInHtml = HTML_LINE.test(text) || (isInHtml && !startsBlock);
      if (
        htmlEnd !== undefined &&
        (startsAlone || startsBlock) &&
        endsAlone(source, at, htmlEnd) &&
        !(
          (isInHtml || HTML_RIGHT_BELOW.test(source.slice(htmlEnd))) &&
          staysInText(source, at, htmlEnd)
        )
      ) {
        blockNoteEnd = htmlEnd;
        blockHtmlNotes.add(margin);
        if (startsAlone) {
          noteLines.add(line);
          openingLines.add(line);
        }
      } else if (at < blockNoteEnd && blockNoteEnd <= at + text.length) {
        noteLines.add(line);
      }
      const lineEnd = text.trimEnd().length;
      const words = isRowOrHeading ? text.replaceAll('|', ' ') : text;
      for (const { index } of text.matchAll(PERCENT_MARK)) {
        const mark = at + index;
        if (isInFormulaOrAddress(mark) || isInCode(mark) || isEscaped(text, index)) continue;
        const [opens, closes] = [true, false].map((isStart) =>
          canStandInText(words, index, isStart),
        );
        const isSign = isPercentInWords(words, index);
        const htmlNote = regionAt(mark, htmlNotes);
        const above = paragraph.length % 2 === 1 ? paragraph.at(-1) : undefined;
        const canOnlyClose = closes && !opens && !isSign;
        if (htmlNote && !(canOnlyClose && above && above.at < htmlNote[0])) continue;
        const beginsLine = mark === margin && index < 4 && !isInItem;
        const endsLine = index + 2 === lineEnd;
        const isEnd = canOnlyClose || (endsLine && !/\d/.test(text[index - 1] ?? ''));
        const beginsBlock = content.startsWith('%%') && mark === firstMark;
        const kindInWords = beginsBlock ? 'title in a block' : 'in words';
        const kindInLine = beginsLine ? 'title' : isEnd ? 'end' : kindInWords;
        const kind = isRowOrHeading ? 'in words' : kindInLine;
        paragraph.push({
          kind,
          line,
          at: mark,
          block,
          isSign,
          opens: kind !== 'end' && opens,
          closes,
          endsLine,
        });
      }
      if (isRowOrHeading) endParagraph();
    }
    startsBlock = text.trim() === '' || isPercentLine || noteLines.has(line);
  }
  endParagraph();
  const notes = notesBesideWordsIn(marks);
  const pairedWithWords = new Set([
    ...endsOfNotesInWords,
    ...notes.flatMap(({ first, last }) => [first.line, last.line]),
  ]);
  const alone = marks.filter(({ kind, line }) => kind === 'alone' && !pairedWithWords.has(line));
  if (alone.length > 1)
    for (const [nth, { line }] of alone.entries()) {
      noteLines.add(line);
      if (nth % 2 === 0 && nth + 1 < alone.length) openingLines.add(line);
    }
  const besideWords = [
    ...notesInWords,
    ...notes.map(({ first, last }): NoteRange => [first.at, last.at + 2]),
  ];
  const noteAt = noteFinder([
    ...htmlNotes,
    ...overBlankLines,
    ...notesOnOwnLines(marks.filter(({ line }) => !pairedWithWords.has(line))),
    ...besideWords,
  ]);
  const noteInWordsAt = noteFinder([
    ...notesInSentences,
    ...overBlankLines,
    ...htmlNotes.filter(([start]) => !blockHtmlNotes.has(start)),
  ]);
  const asRange = ([start, end]: NoteRange) => ({ start, end });
  return {
    noteLines,
    openingLines,
    pairedWithWords,
    notesBesideWords: besideWords.map(asRange),
    notesInOrder: notesInOrder(marks, source).map(asRange),
    amounts,
    noteAt,
    noteInWordsAt,
  };
}

export function noteLineSyntax({ noteLines, openingLines }: NoteMarks): Extension {
  const noteLine: Construct = {
    name: 'noteLine',
    tokenize(effects, ok, nok) {
      const before = this.events.at(-1)?.[1];
      const start = before?.type === 'linePrefix' ? before.start : this.now();
      const isNoteLine = start.column === 1 && noteLines.has(start.line);
      return (code) => {
        if (!isNoteLine) return nok(code);
        effects.enter('content');
        effects.enter('chunkContent', { contentType: 'content' });
        return inLine(code);
      };
      function inLine(code: Code): State | undefined {
        if (code !== null && code >= -2) {
          effects.consume(code);
          return inLine;
        }
        effects.exit('chunkContent');
        effects.exit('content');
        return ok(code);
      }
    },
  };
  const definitionOfPage: Construct = {
    name: 'definitionOfPage',
    tokenize(effects, ok, nok) {
      if (openingLines.has(this.now().line - 1)) return nok;
      const { [LEFT_SQUARE_BRACKET]: constructs = [] } = this.parser.constructs.contentInitial;
      const definition = [constructs].flat().find(({ name }) => name === 'definition');
      return definition?.tokenize.call(this, effects, ok, nok) ?? nok;
    },
  };
  return {
    flow: Object.fromEntries(MARK_STARTS.map((code) => [code, noteLine])),
    contentInitial: { [LEFT_SQUARE_BRACKET]: definitionOfPage },
    disable: { null: ['definition'] },
  };
}

export function remarkNoteLine(this: Processor): void {
  const { parser } = this;
  if (parser === undefined) return;
  const data = this.data();
  this.parser = (document, file) => {
    const { micromarkExtensions = [] } = data;
    const noteMarks = noteMarksOf(document);
    file.data.noteMarks = noteMarks;
    data.micromarkExtensions = [
      ...micromarkExtensions,
      noteLineSyntax(noteMarks),
      detailsLineSyntax(noteMarks),
    ];
    try {
      return parser(document, file);
    } finally {
      data.micromarkExtensions = micromarkExtensions;
    }
  };
}
