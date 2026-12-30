import type { Nodes } from 'mdast';
import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { WRAPPING_TYPES } from './comment-promoter.ts';
import { splitDocumentHeadBom } from './doc-edge-blank-runs.ts';
import { findCode, regionAt, type SortedRegions } from './fence-regions.ts';
import { canStandInText } from './hidden-notes.ts';
import {
  EDGE,
  isPercentInWords,
  noteMarksIn,
  notesInUnclearLines,
  ROOT_EDGE,
  readMarkdownProse,
  replaceRanges,
  type TextRange,
} from './non-rendering-contexts.ts';
import { splitPage } from './parse-with-fallback.ts';
import { parseMarkdownToMdast } from './pipeline.ts';
import { firstIndexNotBefore } from './promoter-position.ts';

const MARK = '(?<!%)%%(?!%)';
const LINE_START = /(?<=^[ \t>]*(?:\[[ xX]\][ \t]+)?%%)/.source;
const MARK_LINE = `${MARK}${LINE_START}(?=[ \\t]*$)`;
const PARAGRAPH_START = `(?<![^${ROOT_EDGE}])`;
const PARAGRAPH_END = `(?![ \\t]*[^ \\t${ROOT_EDGE}])`;
const MARK_PARAGRAPH = `${PARAGRAPH_START}%%${PARAGRAPH_END}`;
const IN_TEXT = `[^${ROOT_EDGE}${EDGE}]`;
const READINGS = [
  [
    `${PARAGRAPH_START}${MARK_LINE}${IN_TEXT}*${MARK_LINE}${PARAGRAPH_END}`,
    `${MARK_PARAGRAPH}(?!\\s*${MARK_PARAGRAPH})[^]*?${MARK_PARAGRAPH}`,
    '<!--.*?--!?>|(?<!%)%%.+?(?<!%)%%(?!%)',
  ],
  ['<!--[^]*?--!?>'],
  [`${MARK_LINE}[^]*?${MARK_LINE}`, `${MARK}(?:${IN_TEXT}*?|${LINE_START}[^]*?)${MARK}`],
].map((forms) => new RegExp(forms.join('|'), 'gm'));
const EDGES_IN_PAGE = new RegExp(`[${ROOT_EDGE}${EDGE}]`, 'g');
const LINE_PREFIX = /^([ \t>]*)([-*+]|\d+[.)]|#{1,6})?[ \t]*$/;
const OPENS_EMPHASIS = /(?<!\S)[*_~=]+$/;
const CLOSES_EMPHASIS = /[*_~=]+(?![\p{L}\p{N}])/uy;
const REST_IS_BLANK = /[ \t]*(?:\r?\n|$)/y;
const SPACES = /[ \t]*/y;
const ONLY_SPACES = /^[ \t]*$/;
const PAGE_LINK = /(?<!\\)\[\[[^[\]|\n]+\|[^[\]\n]*\]\]/g;
const MARK_IN_ROW = /(?<!%|(?<!\\)\\(?:\\\\)*)%%(?!%)|(?<=\d%)%%(?!%)|(?<![\d%\\])%%(?=%(?!%))/g;
const ESCAPE_OR_SIGN = /\\?[\s\S]/g;
const CELL_SIGN_IN_WORDS: Readonly<Record<string, string>> = {
  '|': ' ',
  [ROOT_EDGE]: ' ',
  [EDGE]: ' ',
  '`': '\u00A4',
  $: '\u00A4',
};
const WORD = 'x ';

function byStart(a: TextRange, b: TextRange): number {
  return a.start - b.start;
}

function withoutPercentSigns(note: string): string {
  return note.replaceAll('%', ' ');
}

function endOfMatch(pattern: RegExp, text: string, at: number): number | undefined {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : undefined;
}

function lastLine(text: string): string {
  return text.slice(text.lastIndexOf('\n') + 1);
}

function withoutMarks(comment: string): string {
  return comment.replace(/[%<]/g, ' ');
}

function commentsIn(text: string, offset = 0): TextRange[] {
  const comments: TextRange[] = [];
  let rest = text;
  for (const pattern of READINGS)
    rest = rest.replace(pattern, (comment, at: number) => {
      comments.push({ start: offset + at, end: offset + at + comment.length });
      return withoutMarks(comment);
    });
  return comments;
}

function withMarksOf(notes: readonly TextRange[], text: string, source: string): string {
  const places = new Set(notes.flatMap(({ start, end }) => [start, end - 2]));
  const marks = [...places].filter((at) => source.startsWith('%%', at)).sort((a, b) => a - b);
  return replaceRanges(
    text,
    marks.map((start) => ({ start, end: start + 2 })),
    (mark) => '%'.repeat(mark.length),
  );
}

function isNote(node: Nodes): boolean {
  if (node.type === 'comment' || node.type === 'commentBlock') return true;
  if (!WRAPPING_TYPES.has(node.type) || !('children' in node)) return false;
  return node.children.length > 0 && node.children.every(isNote);
}

function positionsOfPieces(nodes: readonly Nodes[]): ReadonlySet<Nodes['position']> {
  const seen = new Set<Nodes['position']>();
  return new Set(
    nodes.flatMap(({ position }) => {
      if (seen.has(position)) return [position];
      seen.add(position);
      return [];
    }),
  );
}

interface Row extends TextRange {
  readonly dividers: readonly number[];
}

function notesIn(node: Nodes, offset: number, rows: Row[], isInPiece = false): TextRange[] {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  const children: readonly Nodes[] = 'children' in node ? node.children : [];
  const ofPieces = positionsOfPieces(children);
  const inside = children.flatMap((child) =>
    notesIn(child, offset, rows, isInPiece || ofPieces.has(child.position)),
  );
  if (start === undefined || end === undefined) return inside;
  if (node.type === 'tableRow' && node.children.length > 1) {
    const dividers = node.children.slice(1).flatMap((cell) => {
      const at = cell.position?.start.offset;
      return at === undefined ? [] : [at - start];
    });
    rows.push({ start: offset + start, end: offset + end, dividers });
  }
  if (!isNote(node)) return inside;
  const ownNote = { start: offset + start, end: offset + end };
  if (!WRAPPING_TYPES.has(node.type)) return [ownNote];
  if (isInPiece) return inside;
  return [
    {
      start: Math.min(ownNote.start, ...inside.map((note) => note.start)),
      end: Math.max(ownNote.end, ...inside.map((note) => note.end)),
    },
  ];
}

function notesReadByEditor(page: string, notesBesideWords: readonly TextRange[]) {
  const pieces = splitPage(page, (source, definitions) => ({
    root: parseMarkdownToMdast(definitions + source),
    definitions: definitions.length,
  }));
  const pairedOtherwise = new Set(notesBesideWords.flatMap(({ start, end }) => [start, end]));
  const rows: Row[] = [];
  const notes = pieces.flatMap((piece) => {
    if (piece.type !== 'read') return [];
    const { root, definitions } = piece.result;
    return notesIn(root, piece.start - definitions, rows).filter(
      ({ start, end }) =>
        start >= piece.start &&
        (pieces.length === 1 || !(pairedOtherwise.has(start) || pairedOtherwise.has(end))),
    );
  });
  return { notes, rows };
}

function columnAt(dividers: readonly number[], at: number): number {
  return firstIndexNotBefore(dividers.length, (i) => dividers[i] < at);
}

function openMarksIn(text: string): number[] {
  return Array.from(text.matchAll(/%%/g), ({ index }) => index).filter(
    (at) => !isPercentInWords(text, at),
  );
}

interface RowMark {
  readonly start: number;
  readonly cell: number;
  readonly opens: boolean;
  readonly closes: boolean;
  readonly isNumber: boolean;
  readonly isInHtml: boolean;
}

interface PairInRow {
  readonly close: number;
  readonly cost: number;
}

function costOfLeaving({ isNumber, isInHtml }: RowMark, marks: readonly RowMark[]): number {
  return isNumber || isInHtml ? 0 : marks.length;
}

function pairsFrom(marks: readonly RowMark[], open: number): PairInRow[] {
  const first = marks[open];
  const pairs: PairInRow[] = [];
  let leftOver = 0;
  for (let close = open + 1; first.opens && close < marks.length; close++) {
    const last = marks[close];
    const costOfLast = costOfLeaving(last, marks);
    const crossesBorder = first.cell !== last.cell;
    const wouldStayAlone = costOfLeaving(first, marks) + costOfLast > 0;
    const areInOneCell = !crossesBorder && !first.isInHtml;
    if (last.closes && (wouldStayAlone || areInOneCell))
      pairs.push({ close, cost: leftOver + Number(crossesBorder) });
    if (last.closes && costOfLast > 0) break;
    leftOver += costOfLast;
  }
  return pairs;
}

function likelyNotes(marks: readonly RowMark[]): TextRange[] {
  const pairs = marks.map((_mark, open) => pairsFrom(marks, open));
  const least = [...marks.map((mark) => costOfLeaving(mark, marks)), 0];
  for (let nth = marks.length - 1; nth >= 0; nth--) {
    least[nth] += least[nth + 1];
    for (const { close, cost } of pairs[nth])
      least[nth] = Math.min(least[nth], cost + least[close + 1]);
  }
  const reached = new Set([0]);
  const notes: TextRange[] = [];
  for (const [nth, mark] of marks.entries()) {
    if (!reached.has(nth)) continue;
    if (costOfLeaving(mark, marks) + least[nth + 1] === least[nth]) reached.add(nth + 1);
    for (const { close, cost } of pairs[nth]) {
      if (cost + least[close + 1] !== least[nth]) continue;
      reached.add(close + 1);
      notes.push({ start: mark.start, end: marks[close].start + 2 });
    }
  }
  return notes;
}

function mergedRanges(ranges: readonly TextRange[]): TextRange[] {
  const merged: TextRange[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (!last || range.start >= last.end) merged.push(range);
    else merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, range.end) };
  }
  return merged;
}

function shifted(notes: readonly TextRange[], by: number): TextRange[] {
  return notes.map(({ start, end }) => ({ start: start + by, end: end + by }));
}

function notesInLine(words: string): TextRange[] {
  const line = WORD + words;
  const opens = openMarksIn(line);
  if (opens.length === 0) return [];
  const notes = commentsOf(line).comments.flatMap(({ start, end }) => {
    const open = opens[firstIndexNotBefore(opens.length, (i) => opens[i] < start)];
    if (open === undefined || open >= end - 2) return [];
    return [{ start: line.startsWith('%%', start) ? open : start, end }];
  });
  return shifted(notes.sort(byStart), -WORD.length);
}

function withFormatsAround(words: string, notes: readonly TextRange[]): TextRange[] {
  if (notes.length === 0) return [];
  const longer = notesInLine(words).filter(({ start, end }) => {
    const note = notes[firstIndexNotBefore(notes.length, (i) => notes[i].start < start)];
    if (!note || note.end > end) return false;
    const signs = words.slice(start, note.start) + words.slice(note.end, end);
    return signs !== '' && !signs.includes('%');
  });
  return [...notes, ...longer];
}

function notesAcrossCells(
  source: string,
  written: string,
  htmlComments: readonly TextRange[],
  code: readonly SortedRegions[],
  { start, end, dividers }: Row,
): TextRange[] {
  const row = source.slice(start, end);
  const isInCode = (at: number) => code.some((regions) => regionAt(start + at, regions));
  const words = replaceRanges(written.slice(start, end), htmlComments, (text, _range, { length }) =>
    row
      .slice(length, length + text.length)
      .replaceAll('%', (sign, at) => (isInCode(length + at) ? ' ' : sign)),
  ).replace(ESCAPE_OR_SIGN, (sign) => CELL_SIGN_IN_WORDS[sign] ?? sign);
  const linkBars = new Set(
    Array.from(row.matchAll(PAGE_LINK)).flatMap(({ index, 0: link }) =>
      written.startsWith('[[', start + index)
        ? Array.from(link.matchAll(/\|/g), (bar) => index + bar.index)
        : [],
    ),
  );
  const borders = dividers.filter((at) => !linkBars.has(at));
  const marks = Array.from(words.matchAll(MARK_IN_ROW), ({ index }): RowMark => {
    const at = columnAt(dividers, index);
    const before = row.slice((dividers[at - 1] ?? -1) + 1, index).trimEnd();
    const behind = row.slice(index, dividers[at]);
    const isBehindNumber = words[index - 1] === '%';
    const isOfThree = !isBehindNumber && words[index + 2] === '%';
    const canClose = isBehindNumber || (!isOfThree && canStandInText(words, index, false));
    return {
      start: index,
      cell: columnAt(borders, index),
      opens: behind.slice(2).trim() !== '' && canStandInText(words, index, true),
      closes: before !== '' && canClose,
      isNumber:
        isBehindNumber || isPercentInWords(withoutPercentSigns(before) + behind, before.length),
      isInHtml: htmlComments.some((note) => note.start < index && index < note.end),
    };
  });
  return shifted(withFormatsAround(words, mergedRanges(likelyNotes(marks))), start);
}

function barsIn(row: Row, notes: readonly TextRange[]): number {
  let bars = 0;
  let counted = 0;
  for (const { start, end } of notes) {
    const first = Math.max(counted, columnAt(row.dividers, start - row.start));
    counted = Math.max(first, columnAt(row.dividers, end - row.start));
    bars += counted - first;
  }
  return bars;
}

function tableBars(
  rows: readonly Row[],
  source: string,
  { start, end }: TextRange,
  readBefore: readonly TextRange[],
): string {
  const row = rows[firstIndexNotBefore(rows.length, (i) => rows[i].end <= start)];
  if (!row || start < row.start || end > row.end) return '';
  const first = columnAt(row.dividers, start - row.start);
  const last = columnAt(row.dividers, end - row.start);
  if (first === last) return '';
  const leading = first === 0 && ONLY_SPACES.test(source.slice(row.start, start));
  const trailing = last === row.dividers.length && ONLY_SPACES.test(source.slice(end, row.end));
  const bars = last - first - barsIn(row, readBefore);
  return '|'.repeat(bars + Number(leading) + Number(trailing));
}

interface CommentsOfPage {
  readonly comments: TextRange[];
  readonly acrossCells: ReadonlySet<TextRange>;
  readonly rows: readonly Row[];
}

function commentsOf(source: string): CommentsOfPage {
  const { notesBesideWords, notesInOrder, amounts } = noteMarksIn(source);
  const { notes, rows } = notesReadByEditor(source, notesBesideWords);
  const comments = [...notes, ...notesBesideWords].sort(byStart);
  const page = replaceRanges(
    source.replace(EDGES_IN_PAGE, '\uFFFC'),
    [...comments, ...amounts].sort(byStart),
    (note) => note.replace(/(?!^<)[%<]|\\(?=-->$)/g, ' '),
  );
  const { text, labels } = readMarkdownProse(page);
  comments.push(...commentsIn(text));
  for (const { start, end } of labels) {
    const label = page.slice(start, end);
    comments.push(...commentsIn(label, start), ...commentsIn(label.replaceAll('%%', '  '), start));
  }
  comments.push(...notesInOrder);
  const written = withMarksOf([...comments, ...amounts], text, source);
  const without = (notes: readonly TextRange[]) =>
    replaceRanges(written, notes.toSorted(byStart), withoutPercentSigns);
  const left = without(comments);
  const unsettled = without(comments.filter(({ start }) => !isPercentInWords(source, start)));
  comments.push(...notesInUnclearLines(written, left).map(([start, end]) => ({ start, end })));
  const knownEnds = new Map(comments.map(({ start, end }) => [start, end]));
  const htmlComments = comments.filter(({ start }) => source.startsWith('<', start)).sort(byStart);
  const code = findCode(htmlComments.length ? source : '');
  const htmlCommentsIn = ({ start, end }: Row) => {
    const first = firstIndexNotBefore(htmlComments.length, (i) => htmlComments[i].start < start);
    const behind = firstIndexNotBefore(htmlComments.length, (i) => htmlComments[i].start < end);
    return shifted(htmlComments.slice(first, behind), -start);
  };
  const acrossCells = rows
    .filter((row) => unsettled.slice(row.start, row.end).includes('%%'))
    .flatMap((row) => notesAcrossCells(source, written, htmlCommentsIn(row), code, row))
    .filter(({ start, end }) => knownEnds.get(start) !== end);
  return { comments: [...comments, ...acrossCells], acrossCells: new Set(acrossCells), rows };
}

export function withoutMarkdownComments(markdown: string): string {
  if (!markdown.includes('%%') && !markdown.includes('<!--')) return markdown;
  const { source } = splitDocumentHeadBom(stripFrontmatter(markdown).body);
  const { comments, acrossCells, rows } = commentsOf(source);
  let shown = markdown.slice(0, markdown.length - source.length);
  let from = 0;
  const inOrder = comments.sort(byStart);
  for (let nth = 0; nth < inOrder.length; nth += 1) {
    const firstOfAll = nth;
    let { start, end } = inOrder[nth];
    while (
      nth + 1 < inOrder.length &&
      inOrder[nth + 1].start <= (endOfMatch(SPACES, source, end) ?? end)
    ) {
      nth += 1;
      end = Math.max(end, inOrder[nth].end);
    }
    const removed = inOrder.slice(firstOfAll, nth + 1);
    const readBefore = removed.filter((note) => !acrossCells.has(note));
    if (readBefore.length < removed.length) {
      shown += source.slice(from, start) + tableBars(rows, source, { start, end }, readBefore);
      from = end;
      continue;
    }
    const line = lastLine(source.slice(from, start));
    const startsLine = start === line.length || source[start - line.length - 1] === '\n';
    const prefix = startsLine ? LINE_PREFIX.exec(line) : null;
    const lineEnd = endOfMatch(REST_IS_BLANK, source, end);
    const itemGoesOn = prefix?.[2] !== undefined && source.startsWith(`${prefix[1]} `, lineEnd);
    if (prefix !== null && lineEnd !== undefined && !itemGoesOn) {
      start -= line.length;
      end = lineEnd;
    } else {
      const closes = lineEnd ?? endOfMatch(CLOSES_EMPHASIS, source, end);
      if (closes !== undefined) start -= line.length - line.trimEnd().length;
      if (prefix !== null || OPENS_EMPHASIS.test(line))
        end = endOfMatch(SPACES, source, end) ?? end;
    }
    shown += source.slice(from, start);
    from = end;
  }
  return shown + source.slice(from);
}
