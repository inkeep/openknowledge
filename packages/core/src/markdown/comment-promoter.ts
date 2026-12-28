import type { Code, Nodes, Paragraph, PhrasingContent, Root, RootContent, Text } from 'mdast';
import type { Point, Position } from 'unist';
import type { VFile } from 'vfile';
import {
  canStandBetween,
  charsBeside,
  edgeOfFormat,
  formatReader,
  inEachFormat,
  isPercentInWords,
  LONGEST_BESIDE,
} from './hidden-notes.ts';
import type {
  CommentBlockMdast,
  CommentMdast,
  NoteForm,
  NoteLayout,
} from './mdast-augmentation.ts';
import { visitMdastNodes } from './mdast-visit.ts';
import { notesAmong, type PairOf, PERCENT_MARK, pairsInOrder } from './note-line-micromark.ts';
import {
  type Format,
  type Leaf,
  leavesBetween,
  leavesOf,
  type Phrasing,
  type Place,
  sharedDepth,
  spaceOutside,
  treeOf,
} from './phrasing-leaves.ts';
import {
  deriveFragmentPosition,
  escapedValueOffsets,
  firstIndexNotBefore,
  isEscapeDerivedRun,
  sliceTextWithProvenance,
} from './promoter-position.ts';

export function commentPromoterPlugin() {
  return (tree: Root, file: VFile) => {
    const source = typeof file.value === 'string' ? file.value : '';
    if (!source.includes('%%') && !source.includes('<!--')) return;
    handleBlockCommentsAtRoot(tree, source, file.data.noteMarks?.pairedWithWords ?? new Set());
    for (const form of [HTML_FORM, PERCENT_FORM]) promoteInlineNotes(tree, source, form);
    tree.children = tree.children.map(asBlockWhereAlone);
  };
}

function asBlockWhereAlone(node: RootContent): RootContent {
  const [note, ...others] = node.type === 'paragraph' ? (node.children as Nodes[]) : [];
  if (note?.type !== 'comment' || others.length > 0) return node;
  if (note.children.every(({ type }) => type === 'text')) return node;
  const words: Paragraph = { type: 'paragraph', children: note.children };
  const block = noteOf([words], note.data?.sourceForm ?? 'percent', 'inline');
  return { ...block, position: node.position } as unknown as RootContent;
}

function promoteInlineNotes(tree: Root, source: string, form: FormSpec): void {
  const parents: Phrasing[] = [];
  const cut = formatsWithHalfNotes(tree, source, form);
  const holdsMark = (node: Nodes): boolean =>
    node.type === 'text'
      ? node.value.includes(form.open)
      : cut.has(node) && (node as Phrasing).children.some(holdsMark);
  visitMdastNodes(tree, (node) => {
    if (node.type === 'comment' || isWikiLink(node) || cut.has(node)) return;
    if ('children' in node && (node as Phrasing).children.some(holdsMark)) {
      parents.push(node as Phrasing);
    }
  });
  for (const parent of parents.reverse()) promoteNotesAmong(parent, cut, source, form);
}

interface BlockNote {
  last: number;
  block: CommentBlockMdast;
}

function handleBlockCommentsAtRoot(
  tree: Root,
  source: string,
  pairedWithWords: ReadonlySet<number>,
): void {
  const { children } = tree;
  const htmlNotes = htmlNotesIn(children, source);
  const percentNotes = percentNotesIn(children, htmlNotes, pairedWithWords);
  const read: RootContent[] = [];
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    const note =
      percentNotes.get(index) ?? htmlNotes.get(index) ?? percentNoteOnItsLine(child, index, source);
    if (note === undefined) {
      read.push(child);
      continue;
    }
    const position = spanPosition(child, children[note.last]);
    if (position !== undefined) note.block.position = position;
    read.push(note.block as unknown as RootContent);
    index = note.last;
  }
  tree.children = read;
}

function percentNoteOnItsLine(
  node: RootContent,
  index: number,
  source: string,
): BlockNote | undefined {
  if (node.type !== 'paragraph') return undefined;
  const stripped = stripPercentDelimiters(node, source);
  if (stripped === null || boundaryDelimitersEscaped(node)) return undefined;
  return { last: index, block: noteOf([stripped], 'percent', 'inline') };
}

function noteOf(children: Nodes[], sourceForm: NoteForm, sourceLayout: NoteLayout) {
  const block: CommentBlockMdast = {
    type: 'commentBlock',
    children,
    data: { sourceForm, sourceLayout },
  };
  return block;
}

type NoteRange = readonly [first: number, last: number];

function percentNotesIn(
  children: readonly RootContent[],
  htmlNotes: ReadonlyMap<number, BlockNote>,
  pairedWithWords: ReadonlySet<number>,
): Map<number, BlockNote> {
  const isPaired = (point: Point | undefined) =>
    point !== undefined && pairedWithWords.has(point.line);
  const isMark = (at: number) =>
    isPercentMark(children[at]) && !isPaired(children[at].position?.start);
  const endOf = (at: number) => {
    const end = markAtEndOf(children[at]);
    return isPaired(end?.point) ? undefined : end;
  };
  const isEnd = (at: number) => endOf(at) !== undefined;
  const isEndBehindWords = (at: number) => endOf(at)?.isAlone === false;
  const pairsWith = (isEndOfBlock: (at: number) => boolean) =>
    percentNoteRanges(children, htmlNotes, isMark, isEndOfBlock);
  const endsOutside = (notes: readonly NoteRange[], isEndOfBlock: (at: number) => boolean) => {
    const lastOf = new Map(notes);
    const outside = new Set<number>();
    for (let at = 0; at < children.length; at += 1) {
      const last = lastOf.get(at) ?? htmlNotes.get(at)?.last;
      if (last !== undefined) at = last;
      else if (isEndOfBlock(at)) outside.add(at);
    }
    return outside;
  };
  const onOwnLines = pairsWith(() => false);
  const readWith = (isEndOfBlock: (at: number) => boolean) => {
    const outside = endsOutside(onOwnLines.notes, isEndOfBlock);
    if (onOwnLines.allPairUp && outside.size === 0) return onOwnLines;
    const withOutside = pairsWith((at) => outside.has(at));
    const withEnds = withOutside.allPairUp ? withOutside : pairsWith(isEndOfBlock);
    return withEnds.allPairUp || outside.size > 0 ? withEnds : onOwnLines;
  };
  let read = readWith(isEndBehindWords);
  if (!read.allPairUp || endsOutside(read.notes, isEnd).size > 0) {
    const withEveryEnd = readWith(isEnd);
    if (withEveryEnd.allPairUp) read = withEveryEnd;
  }
  const notes = new Map<number, BlockNote>();
  for (const [first, last] of read.notes) {
    const endOfBlock = isPercentMark(children[last]) ? undefined : markAtEndOf(children[last]);
    endOfBlock?.takeOut();
    const inside = children.slice(first + 1, endOfBlock === undefined ? last : last + 1) as Nodes[];
    const layout = touches(children[first], children[first + 1]) ? 'tight' : 'block';
    notes.set(first, { last, block: noteOf(inside, 'percent', layout) });
  }
  return notes;
}

function percentNoteRanges(
  children: readonly RootContent[],
  htmlNotes: ReadonlyMap<number, BlockNote>,
  isMark: (at: number) => boolean,
  isEndOfBlock: (at: number) => boolean,
): { readonly notes: readonly NoteRange[]; readonly allPairUp: boolean } {
  const touchesText = (mark: number, text: number) =>
    !isMark(text) && touches(children[Math.min(mark, text)], children[Math.max(mark, text)]);
  const isCompact = (first: number, last: number) =>
    touchesText(first, first + 1) && (isEndOfBlock(last) || touchesText(last, last - 1));

  const marksAndHtmlNotes: NoteRange[] = [];
  for (let at = 0; at < children.length; at += 1) {
    const html = htmlNotes.get(at);
    if (html === undefined) {
      if (isMark(at) || isEndOfBlock(at)) marksAndHtmlNotes.push([at, at]);
      continue;
    }
    if (html.block.data?.sourceLayout === 'tight') marksAndHtmlNotes.push([at, html.last]);
    at = html.last;
  }
  const isSingle = ([first, last]: NoteRange) => first === last;
  const allPairUp = marksAndHtmlNotes.filter(isSingle).length % 2 === 0;

  const marksAndCompactNotes: NoteRange[] = [];
  let marksLeft = 0;
  let above: { mark: number; index: number } | undefined;
  for (const range of marksAndHtmlNotes) {
    const [mark] = range;
    if (!isSingle(range)) {
      marksAndCompactNotes.push(range);
      continue;
    }
    if (above !== undefined) {
      const opensNote = allPairUp && marksLeft % 2 === 1 && touchesText(above.mark, above.mark + 1);
      if (opensNote || isCompact(above.mark, mark)) {
        marksAndCompactNotes.length = above.index;
        marksAndCompactNotes.push([above.mark, mark]);
        marksLeft -= 1;
        above = undefined;
        continue;
      }
    }
    above = isMark(mark) ? { mark, index: marksAndCompactNotes.length } : undefined;
    marksAndCompactNotes.push(range);
    marksLeft += 1;
  }

  const notes: NoteRange[] = [];
  let open: number | undefined;
  for (const [first, last] of marksAndCompactNotes) {
    const isOneTooMany = marksLeft % 2 === 0;
    if (!isSingle([first, last])) {
      if (isOneTooMany) open = undefined;
      if (open === undefined && isMark(first)) notes.push([first, last]);
      continue;
    }
    marksLeft -= 1;
    if (open === undefined) {
      if (isMark(first)) open = first;
    } else if (isOneTooMany && first === open + 1 && isMark(first)) {
      open = first;
    } else if (!isOneTooMany || !touchesText(first, first + 1) || touchesText(first, first - 1)) {
      if (first > open + 1 || isEndOfBlock(first)) notes.push([open, first]);
      open = undefined;
    }
  }
  return { notes, allPairUp };
}

const LAST_LINE = /\r?\n[ \t]*%%[ \t]*$/;
const MARK_AT_END = /(?:^|\r?\n)[ \t]*%%[ \t]*$/;

interface MarkAtEnd {
  readonly isAlone: boolean;
  readonly point: Point | undefined;
  readonly takeOut: () => void;
}

function markAtEndOf(node: Nodes | undefined): MarkAtEnd | undefined {
  if (node === undefined || !('children' in node)) return undefined;
  const children = node.children as RootContent[];
  const last = children.at(-1);
  if (last !== undefined && isPercentMark(last)) {
    if (children.filter(isPercentMark).length % 2 === 0) return undefined;
    const isAlone = children.length === 1;
    const rest = isAlone ? [{ ...last, children: [] }] : [];
    const point = last.position?.end;
    return { isAlone, point, takeOut: () => children.splice(-1, 1, ...rest) };
  }
  if (last?.type !== 'text') return markAtEndOf(last);
  const text = node.children.map(textWithoutEscapes).join('');
  if (!LAST_LINE.test(text)) return undefined;
  const marks = Array.from(text.matchAll(PERCENT_MARK), ({ index }) => index);
  if (marks.filter((at) => !isPercentInWords(text, at)).length % 2 === 0) return undefined;
  return {
    isAlone: false,
    point: last.position?.end,
    takeOut: () => {
      last.value = last.value.replace(MARK_AT_END, '');
    },
  };
}

function textWithoutEscapes(node: Nodes): string {
  if (node.type === 'break') return '\n';
  if (node.type !== 'text') return '\uFFFC';
  const escaped = escapedValueOffsets(node);
  return node.value.replace(/%/g, (mark, at: number) => (escaped?.has(at) ? '\uFFFC' : mark));
}

function htmlNotesIn(children: readonly RootContent[], source: string): Map<number, BlockNote> {
  const notes = new Map<number, BlockNote>();
  if (!source.includes('<!--')) return notes;
  for (let index = 0; index < children.length; index += 1) {
    const start = htmlNoteStart(children[index]);
    if (start === undefined) continue;
    let end = index;
    let endInCode: number | undefined;
    let isPastEndInCode = false;
    const isAnotherNote = (node: Nodes) => isPastEndInCode && holdsHtmlMark(node, '<!--');
    for (; end < children.length; end += 1) {
      const node = children[end];
      if (isAnotherNote(node) || holdsHtmlMark(node, '-->')) break;
      isPastEndInCode ||= holdsEndAsLiteral(node);
      if (endsWithArrow(node)) endInCode ??= end;
    }
    const isLeftOpen = end === children.length || isAnotherNote(children[end]);
    const noteUpTo = (last: number | undefined) => {
      const block =
        last === undefined ? undefined : htmlNoteBetween(children, index, last, start, source);
      return last === undefined || block === undefined ? undefined : { last, block };
    };
    const note = (isLeftOpen ? undefined : noteUpTo(end)) ?? noteUpTo(endInCode);
    if (note !== undefined) notes.set(index, note);
    else if (end === children.length) break;
    index = note?.last ?? (isLeftOpen ? end - 1 : end);
  }
  return notes;
}

function htmlNoteStart(node: RootContent): string | undefined {
  const first = node.type === 'paragraph' ? node.children[0] : undefined;
  if (first?.type !== 'text') return undefined;
  const mark = /^\s*<!--\s*/.exec(first.value)?.[0];
  return mark !== undefined && markOffsets(first, '<!--')[0] === mark.indexOf('<')
    ? mark
    : undefined;
}

function htmlNoteBetween(
  children: readonly RootContent[],
  from: number,
  to: number,
  mark: string,
  source: string,
): CommentBlockMdast | undefined {
  const opener = children[from] as Paragraph;
  const closer = children[to];
  const start = { index: 0, offset: mark.length };
  const paragraphBetween = (node: Paragraph, first: DelimiterHit, past: DelimiterHit) => {
    const inline = nodesBetween(node.children, first, past, source);
    return inline.length > 0 ? [{ type: 'paragraph' as const, children: inline }] : [];
  };
  const above =
    from === to
      ? []
      : [
          ...paragraphBetween(opener, start, { index: opener.children.length, offset: 0 }),
          ...children.slice(from + 1, to),
        ];
  if (isIndentedCode(closer)) {
    const value = closer.value.trimEnd().slice(0, -3).trimEnd();
    const inside = [...above, ...(value === '' ? [] : [{ ...closer, value }])];
    return inside.length > 0 ? noteOf(inside, 'html', 'inline') : undefined;
  }
  if (closer.type !== 'paragraph') return undefined;
  const last = closer.children.at(-1);
  const isEnd = (node: Nodes) => holdsHtmlMark(node, '-->');
  if (last?.type !== 'text' || closer.children.slice(0, -1).some(isEnd)) return undefined;
  const end = last.value.trimEnd().length - 3;
  if (markOffsets(last, '-->')[0] !== end) return undefined;

  const stop = {
    index: closer.children.length - 1,
    offset: last.value.slice(0, end).trimEnd().length,
  };
  const inside =
    from === to
      ? paragraphBetween(opener, start, stop)
      : [...above, ...paragraphBetween(closer, { index: 0, offset: 0 }, stop)];
  if (inside.length === 0) return undefined;
  const isMarkAlone = (node: Paragraph, text: string) =>
    node.children.length === 1 && (node.children[0] as Text).value.trim() === text;
  const standsAlone = isMarkAlone(opener, '<!--') && isMarkAlone(closer, '-->');
  const layout = !standsAlone ? 'inline' : touches(opener, children[from + 1]) ? 'tight' : 'block';
  return noteOf(inside, 'html', layout);
}

function holdsHtmlMark(node: Nodes, mark: '<!--' | '-->'): boolean {
  if (node.type === 'text') return markOffsets(node, mark).length > 0;
  if (isWikiLink(node) || !('children' in node)) return false;
  return node.children.some((child) => holdsHtmlMark(child, mark));
}

function endsWithArrow(node: Nodes): boolean {
  return isIndentedCode(node) && node.value.trimEnd().endsWith('-->');
}

function holdsEndAsLiteral(node: Nodes): boolean {
  return (node.type === 'inlineMath' || isIndentedCode(node)) && node.value.includes('-->');
}

function holdsEndInside(node: Nodes): boolean {
  return holdsEndAsLiteral(node) || (node.type !== 'text' && holdsHtmlMark(node, '-->'));
}

function isWikiLink({ type }: Nodes): boolean {
  return type === 'wikiLink' || type === 'wikiLinkEmbed';
}

function isIndentedCode(node: Nodes): node is Code {
  return node.type === 'code' && node.data?.sourceStyle === 'indented';
}

function isPercentMark(node: RootContent | undefined): node is Paragraph {
  if (node?.type !== 'paragraph' || node.children.length !== 1) return false;
  const [only] = node.children;
  if (only.type !== 'text' || only.value.trim() !== '%%') return false;
  return !isEscapeDerivedRun(escapedValueOffsets(only), only.value.indexOf('%%'), 2);
}

function touches(above: RootContent | undefined, below: RootContent | undefined): boolean {
  const end = above?.position?.end.line;
  return end !== undefined && end + 1 === below?.position?.start.line;
}

function spanPosition(first: RootContent, last: RootContent): Position | undefined {
  const start = first.position?.start;
  const end = last.position?.end;
  return start === undefined || end === undefined ? undefined : { start, end };
}

function boundaryDelimitersEscaped(p: Paragraph): boolean {
  const first = p.children[0] as Text;
  const last = p.children[p.children.length - 1] as Text;
  const openAt = first.value.length - first.value.trimStart().length;
  const closeAt = last.value.trimEnd().length - 2;
  return (
    isEscapeDerivedRun(escapedValueOffsets(first), openAt, 2) ||
    isEscapeDerivedRun(escapedValueOffsets(last), closeAt, 2)
  );
}

function stripPercentDelimiters(p: Paragraph, source: string): Paragraph | null {
  if (p.children.length < 2) return null;
  const first = p.children[0];
  const last = p.children[p.children.length - 1];
  if (first.type !== 'text' || last.type !== 'text') return null;

  const firstTrimmed = first.value.trimStart();
  if (!firstTrimmed.startsWith('%%') || firstTrimmed.startsWith('%%%')) return null;
  const lastTrimmed = last.value.trimEnd();
  if (!lastTrimmed.endsWith('%%') || lastTrimmed.endsWith('%%%')) return null;

  let firstFrom = first.value.length - firstTrimmed.length + 2;
  if (first.value[firstFrom] === ' ') firstFrom += 1;
  let lastTo = lastTrimmed.length - 2;
  if (last.value[lastTo - 1] === ' ') lastTo -= 1;
  const strippedFirst = first.value.slice(firstFrom);
  const strippedLast = last.value.slice(0, lastTo);

  if (strippedFirst.indexOf('%%') !== -1) return null;
  if (strippedLast.indexOf('%%') !== -1) return null;
  if (p.children.slice(1, -1).some((child) => percentMarksWithin(child) > 0)) return null;

  const middleHasContent = p.children.slice(1, -1).some((ch) => {
    if (ch.type === 'text') return ch.value.trim().length > 0;
    return true;
  });
  const hasContent =
    middleHasContent || strippedFirst.trim().length > 0 || strippedLast.trim().length > 0;
  if (!hasContent) return null;

  const newChildren: Paragraph['children'] = [];
  if (strippedFirst.length > 0) {
    newChildren.push(sliceTextWithProvenance(source, first, firstFrom, first.value.length));
  }
  for (let i = 1; i < p.children.length - 1; i++) {
    newChildren.push(p.children[i]);
  }
  if (strippedLast.length > 0) {
    newChildren.push(sliceTextWithProvenance(source, last, 0, lastTo));
  }
  if (newChildren.length === 0) return null;

  return { type: 'paragraph', children: newChildren };
}

function markOffsets(node: Text, mark: '<!--' | '-->'): number[] {
  const escaped = escapedValueOffsets(node);
  const from = mark === '-->' ? 1 : 0;
  const offsets: number[] = [];
  for (let at = node.value.indexOf(mark); at !== -1; ) {
    const isEscaped = isEscapeDerivedRun(escaped, at + from, mark.length - from);
    if (!isEscaped) offsets.push(at);
    at = node.value.indexOf(mark, at + (isEscaped ? 1 : mark.length));
  }
  return offsets;
}

export const WRAPPING_TYPES: ReadonlySet<string> = new Set([
  'strong',
  'emphasis',
  'delete',
  'mark',
  'underline',
  'link',
  'linkReference',
]);

function formatsWithHalfNotes(tree: Root, source: string, form: FormSpec): ReadonlySet<Nodes> {
  const cut = new Set<Nodes>();
  const leftOpenIn = (node: Nodes, marksIn: FormSpec['marksIn'][number]): string => {
    if (node.type === 'text') return marksIn(node);
    if (node.type === 'break') return '\n';
    if (node.type === 'comment' || isWikiLink(node) || !('children' in node)) return '';
    const marks = (node.children as Nodes[]).map((child) => leftOpenIn(child, marksIn)).join('');
    const left = form.leftOpen(marks);
    if (left.trim() !== '' && !isMarkAlone(node) && canBeCut(node, source)) cut.add(node);
    return left;
  };
  for (const marksIn of form.marksIn) leftOpenIn(tree, marksIn);
  return cut;
}

function isMarkAlone(node: Nodes): boolean {
  if (node.type === 'text') return node.value.trim() === '%%';
  return 'children' in node && node.children.length === 1 && isMarkAlone(node.children[0]);
}

function canBeCut(node: Nodes, source: string): boolean {
  if (node.type === 'linkReference') return node.referenceType === 'full';
  if (node.type === 'link') return source[node.position?.start.offset ?? -1] === '[';
  return isWrapping(node);
}

function standInOnePiece(leaves: readonly Leaf[], [open, close]: DelimiterPair): boolean {
  return standInOneFormat(leaves[open.index], leaves[close.index]);
}

function standInOneFormat(leaf: Leaf, other: Leaf): boolean {
  const { length } = leaf.formats;
  return other.formats.length === length && sharedDepth([leaf, other]) === length;
}

interface FormSpec {
  readonly sourceForm: NoteForm;
  readonly open: string;
  readonly close: string;
  readonly marksIn: readonly ((node: Text) => string)[];
  readonly leftOpen: (marks: string) => string;
}

const HTML_FORM: FormSpec = {
  sourceForm: 'html',
  open: '<!--',
  close: '-->',
  marksIn: [htmlMarksIn],
  leftOpen: (marks) => marks.replace(/<+/g, '<').replace(/<>/g, '').replace(/>+/g, '>'),
};
const PERCENT_FORM: FormSpec = {
  sourceForm: 'percent',
  open: '%%',
  close: '%%',
  marksIn: [
    (node) => linesAndPercentMarks(node).map(facingOf).join(''),
    (node) =>
      linesAndPercentMarks(node)
        .filter(({ index }) => !isPercentInWords(node.value, index))
        .map(facingOf)
        .join(''),
  ],
  leftOpen: (marks) => marks.replace(/<.|%[%>]|>>/g, '').replace(/\n+/g, '\n'),
};

function facingOf({ 0: found, index, input }: RegExpExecArray): '\n' | '<' | '>' | '%' {
  if (found === '\n') return found;
  const before = input[index - 1] ?? '';
  const after = input[index + found.length] ?? '';
  if (/^\s\S$/.test(before + after)) return '<';
  return /^\S\s$/.test(before + after) ? '>' : '%';
}

function htmlMarksIn(node: Text): string {
  const marks = [
    ...markOffsets(node, '<!--').map((offset) => ({ mark: '<', offset })),
    ...markOffsets(node, '-->').map((offset) => ({ mark: '>', offset })),
  ];
  return marks
    .sort((a, b) => a.offset - b.offset)
    .map(({ mark }) => mark)
    .join('');
}

interface DelimiterHit {
  index: number;
  offset: number;
}

type DelimiterPair = readonly [open: DelimiterHit, close: DelimiterHit];

function htmlPairsInOrder(children: readonly PhrasingContent[]): DelimiterPair[] {
  const pairs: DelimiterPair[] = [];
  const openers = collectDelimiterHits(children, '<!--');
  const closers = collectDelimiterHits(children, '-->');
  let next = 0;
  let last: DelimiterHit | undefined;
  for (const [nth, open] of openers.entries()) {
    if (last !== undefined && !isBehind(open, last)) continue;
    const lastOfOpen = { index: open.index, offset: open.offset + HTML_FORM.open.length - 1 };
    while (next < closers.length && !isBehind(closers[next], lastOfOpen)) next += 1;
    if (next === closers.length) break;
    const above = openers[nth + 1];
    const isAnotherNote = above !== undefined && isBehind(closers[next], above);
    if (isAnotherNote && children.slice(open.index, above.index).some(holdsEndInside)) continue;
    last = closers[next];
    pairs.push([open, last]);
  }
  return pairs;
}

function isBehind(hit: DelimiterHit, other: DelimiterHit): boolean {
  return hit.index === other.index ? hit.offset > other.offset : hit.index > other.index;
}

function pairAround(
  pairs: readonly DelimiterPair[],
  mark: DelimiterHit,
): DelimiterPair | undefined {
  const at = firstIndexNotBefore(pairs.length, (nth) => isBehind(mark, pairs[nth][1]));
  return at < pairs.length && isBehind(mark, pairs[at][0]) ? pairs[at] : undefined;
}

function inOrderOfPlace(a: DelimiterHit, b: DelimiterHit): number {
  return a.index - b.index || a.offset - b.offset;
}

function joinedPairs(pairs: readonly DelimiterPair[]): DelimiterPair[] {
  const joined: [open: DelimiterHit, close: DelimiterHit][] = [];
  const inOrder = pairs.toSorted(([a], [b]) => inOrderOfPlace(a, b));
  for (const [open, close] of inOrder) {
    const last = joined.at(-1);
    if (last === undefined || isBehind(open, last[1])) joined.push([open, close]);
    else if (isBehind(close, last[1])) last[1] = close;
  }
  return joined;
}

function htmlPairsOutsideNotes(leaves: readonly Leaf[], source: string): DelimiterPair[] {
  const children = leaves.map(({ node }) => node);
  const pairs = htmlPairsInOrder(children);
  const htmlAround = (mark: DelimiterHit) => pairAround(pairs, mark);
  const withLoneMark = new Set<DelimiterPair>();
  for (const [index, child] of children.entries()) {
    if (child.type !== 'text' || pairs.length === 0) continue;
    for (const { 0: found, index: offset } of linesAndPercentMarks(child)) {
      if (found === '\n') continue;
      const mark = { index, offset };
      const html = isSignInWords(children, mark) ? undefined : htmlAround(mark);
      if (html && !withLoneMark.delete(html)) withLoneMark.add(html);
    }
  }
  if (withLoneMark.size === 0) return pairs;
  const endInHtml = percentNotesAmong(leaves, source).pairs.filter(([open, close]) => {
    const html = htmlAround(close);
    return (
      html !== undefined &&
      withLoneMark.has(html) &&
      htmlAround(open) === undefined &&
      !isSignInWords(children, close) &&
      canStandAt(leaves, open, true)
    );
  });
  if (endInHtml.length === 0) return pairs;
  const placeOf = ({ index, offset }: DelimiterHit) => `${index}:${offset}`;
  const outside = percentNotesAmong(leaves, source, (mark) => htmlAround(mark) !== undefined);
  const isPaired = new Set([...outside.pairs.flat(), ...outside.marksOverLines].map(placeOf));
  const inNotes = new Set(
    endInHtml
      .filter(([open]) => !isPaired.has(placeOf(open)))
      .map(([, close]) => htmlAround(close)),
  );
  return pairs.filter((pair) => !inNotes.has(pair));
}

const LINE_BREAK_OR_MARK = new RegExp(`\\n|${PERCENT_MARK.source}`, 'g');
const LINE_BREAK_MARK_OR_RUN = new RegExp(`${LINE_BREAK_OR_MARK.source}|(?<!%)%%(?=%%)`, 'g');

type MarkInLine = DelimiterHit | 'in a component';

interface NotesInFormats {
  readonly inOneLine: readonly DelimiterPair[];
  readonly overLines: readonly DelimiterPair[];
}

function notesInFormats(
  lines: readonly (readonly DelimiterHit[])[],
  formatOf: (mark: DelimiterHit) => string,
  canStand: (mark: DelimiterHit, opens: boolean) => boolean,
): NotesInFormats | undefined {
  const lineOf = new Map(
    lines.flatMap((marks, line) => marks.map((mark) => [mark, line] as const)),
  );
  const inOneLine: DelimiterPair[] = [];
  const overLines: DelimiterPair[] = [];
  for (const marks of inEachFormat(lineOf.keys(), formatOf)) {
    const found = notesAmong(marks, () => false, canStand);
    if (found === undefined) return undefined;
    for (const [open, close] of found.notes)
      (lineOf.get(open) === lineOf.get(close) ? inOneLine : overLines).push([open, close]);
  }
  return { inOneLine, overLines };
}

interface PercentNotes {
  readonly pairs: readonly DelimiterPair[];
  readonly marksOverLines: readonly DelimiterHit[];
}

function percentNotesAmong(
  leaves: readonly Leaf[],
  source: string,
  isLeftOut: (mark: DelimiterHit) => boolean = () => false,
): PercentNotes {
  const children = leaves.map(({ node }) => node);
  const formatIn = formatReader(source);
  const formatsOf: string[] = [];
  const formatOf = ({ index }: DelimiterHit) => {
    formatsOf[index] ??= [
      ...leaves[index].formats.reduce(formatIn, new Map<string, number>()),
    ].join();
    return formatsOf[index];
  };
  const lines: MarkInLine[][] = [[]];
  for (const [index, child] of children.entries()) {
    if (child.type !== 'text') {
      if (containsLineBreak(child)) lines.push([]);
      else if (percentMarksWithin(child) % 2 === 1) lines.at(-1)?.push('in a component');
      continue;
    }
    for (const { 0: found, index: offset } of linesAndPercentMarks(child, LINE_BREAK_MARK_OR_RUN)) {
      if (found === '\n') lines.push([]);
      else if (!isLeftOut({ index, offset })) lines.at(-1)?.push({ index, offset });
    }
  }
  const isMisread = ([open, close]: DelimiterPair, isOnlyPair = true) =>
    isBesidePercent(children, close) ||
    (!standInOneFormat(leaves[open.index], leaves[close.index]) &&
      ((!canStandAt(leaves, open, true) && (isOnlyPair || isSignInWords(children, close))) ||
        startsWord(leaves, close)));
  const isAmount = (mark: MarkInLine) => mark !== 'in a component' && isSignInWords(children, mark);
  const isStray = (mark: MarkInLine) =>
    mark !== 'in a component' &&
    leaves[mark.index].formats.length > 0 &&
    isBetweenWords(children, mark);
  const canStand = (mark: MarkInLine, opens: boolean) =>
    mark === 'in a component' || canStandAt(leaves, mark, opens);
  const ofMarks = (pairs: readonly PairOf<MarkInLine>[]) =>
    pairs.flatMap(([open, close]): DelimiterPair[] =>
      open === 'in a component' || close === 'in a component' ? [] : [[open, close]],
    );
  const isRight = (inLine: readonly PairOf<MarkInLine>[]) => {
    const pairs = ofMarks(inLine);
    return !pairs.some((pair) => isMisread(pair, pairs.length === 1));
  };
  const readLine = (inLine: readonly MarkInLine[]) => {
    const [first] = inLine;
    if (inLine.length === 0) return { first, pairs: [], fits: true };
    const found = notesAmong(inLine, isAmount, canStand, isRight, isStray);
    if (found) return { first, pairs: ofMarks(found.notes), fits: true };
    const costOf = (marks: readonly MarkInLine[]) => {
      if (marks.length === 0 || marks.length % 2 === 1 || !isRight(pairsInOrder(marks)))
        return Number.POSITIVE_INFINITY;
      const misplaced = marks.filter((mark, at) => !canStand(mark, at % 2 === 0));
      const openedByAmounts = marks.filter((mark, at) => at % 2 === 0 && isAmount(mark));
      return misplaced.length + openedByAmounts.length + inLine.length - marks.length;
    };
    const withoutAmounts = inLine.filter((mark) => !isAmount(mark));
    const cheapest = costOf(inLine) < costOf(withoutAmounts) ? inLine : withoutAmounts;
    const marks = inLine.filter((mark) => mark !== 'in a component');
    const whereTheyStand = pairsWhereTheyStand(leaves, marks, isMisread);
    const leftOver = marks.length - whereTheyStand.length * 2;
    const isInOrder = costOf(cheapest) <= leftOver;
    const pairs = isInOrder ? ofMarks(pairsInOrder(cheapest)) : whereTheyStand;
    return { first, pairs, fits: false };
  };
  const isInFormatOf = (open: DelimiterHit, mark: MarkInLine) =>
    mark !== 'in a component' && formatOf(mark) === formatOf(open);
  const marksOverLines: DelimiterHit[] = [];
  let openAbove: DelimiterHit | undefined;
  let fitsAcross = true;
  const acrossFormats = lines.flatMap((marksAndRuns, nth) => {
    const withoutRuns = marksAndRuns.filter(
      (mark) => mark === 'in a component' || !isInRun(children, mark),
    );
    const [firstRun] = marksAndRuns;
    const isOpenedByRun = withoutRuns.length % 2 === 1 && firstRun !== withoutRuns[0];
    const inLine = isOpenedByRun ? [firstRun, ...withoutRuns] : withoutRuns;
    if (inLine.length === 0) return [];
    const above = openAbove;
    const last = inLine[inLine.length - 1];
    const canOpenLast = last !== 'in a component' && !isAmount(last) && canStand(last, true);
    const rest = above ? inLine.slice(1) : inLine;
    const readings = [
      ...(above && isAmount(inLine[0]) ? [] : [inLine]),
      rest,
      ...(canOpenLast && nth < lines.length - 1 ? [inLine.slice(0, -1), rest.slice(0, -1)] : []),
    ].map(readLine);
    const endsAbove = above && isInFormatOf(above, inLine[0]) && canStand(inLine[0], false);
    const reading = readings.find(
      ({ pairs: [first], fits }) =>
        fits && !(endsAbove && first?.[0] === inLine[0] && !standInOnePiece(leaves, first)),
    );
    const isClear = reading !== undefined && !inLine.slice(0, 2).every(isAmount);
    const isInOneFormat = above !== undefined && inLine.every((mark) => isInFormatOf(above, mark));
    if (isInOneFormat && inLine.length > 1 && !isClear) {
      marksOverLines.push(above);
      openAbove = canOpenLast ? last : undefined;
      return [];
    }
    const { first, pairs, fits } = reading ?? readLine(rest);
    if (above && first !== inLine[0]) marksOverLines.push(above);
    if (above && first !== inLine[0] && inLine[0] !== 'in a component')
      marksOverLines.push(inLine[0]);
    fitsAcross &&= fits;
    openAbove = canOpenLast && !pairs.some(([, close]) => close === last) ? last : undefined;
    return pairs;
  });
  const marksInLines = lines.map((marks) =>
    marks.filter(
      (mark): mark is DelimiterHit => mark !== 'in a component' && !isInRun(children, mark),
    ),
  );
  const hasAmounts = marksInLines.flat().some(isAmount);
  const withoutAmounts = marksInLines.map((marks) => marks.filter((mark) => !isAmount(mark)));
  const isInFormats = new Set(withoutAmounts.flat().map(formatOf)).size > 1;
  const readings = [
    isInFormats ? notesInFormats(withoutAmounts, formatOf, canStand) : undefined,
    hasAmounts ? notesInFormats(withoutAmounts, () => '', canStand) : undefined,
  ].filter((reading) => reading !== undefined);
  if (readings.length === 0) return { pairs: acrossFormats, marksOverLines };
  const inOneLine = readings.flatMap((reading) => reading.inOneLine);
  const overLines = readings.flatMap((reading) => reading.overLines);
  const inLines = hasAmounts || fitsAcross ? [...inOneLine, ...acrossFormats] : inOneLine;
  const notes = joinedPairs([...inLines, ...overLines]);
  const noteWith = (mark: DelimiterHit) =>
    notes[firstIndexNotBefore(notes.length, (nth) => isBehind(mark, notes[nth][1]))];
  const leftToPage = new Set(overLines.map(([open]) => noteWith(open)));
  return {
    pairs: notes.filter((note) => !leftToPage.has(note)),
    marksOverLines: [
      ...marksOverLines,
      ...[...inLines, ...overLines].flat().filter((mark) => leftToPage.has(noteWith(mark))),
    ],
  };
}

function isInRun(children: readonly PhrasingContent[], { index, offset }: DelimiterHit): boolean {
  return (children[index] as Text).value.startsWith('%%', offset + 2);
}

function linesAndPercentMarks(node: Text, pattern = LINE_BREAK_OR_MARK): RegExpExecArray[] {
  const escaped = escapedValueOffsets(node);
  return [...node.value.matchAll(pattern)].filter(
    ({ 0: found, index }) => found === '\n' || !isEscapeDerivedRun(escaped, index, 2),
  );
}

function percentMarksWithin(node: Nodes): number {
  if (node.type === 'text')
    return linesAndPercentMarks(node).filter(({ 0: found }) => found !== '\n').length;
  if (node.type === 'comment' || isWikiLink(node) || !('children' in node)) return 0;
  return node.children.reduce((count, child) => count + percentMarksWithin(child), 0);
}

function isBesidePercent(
  children: readonly PhrasingContent[],
  { index, offset }: DelimiterHit,
): boolean {
  return (children[index] as Text).value[offset + 2] === '%';
}

function isSignInWords(children: readonly PhrasingContent[], mark: DelimiterHit): boolean {
  return isPercentInWords((children[mark.index] as Text).value, mark.offset);
}

function isBetweenWords(children: readonly PhrasingContent[], mark: DelimiterHit): boolean {
  const { value } = children[mark.index] as Text;
  return (
    /^\s\S/.test(value.slice(mark.offset + 2, mark.offset + 4)) &&
    /\S\s$/.test(value.slice(Math.max(mark.offset - 2, 0), mark.offset))
  );
}

function startsWord(leaves: readonly Leaf[], mark: DelimiterHit): boolean {
  const { value } = leaves[mark.index].node as Text;
  const isBeforeLetter = /[\p{L}\p{N}]/u.test(value[mark.offset + 2] ?? '');
  return isBeforeLetter && !canStandAt(leaves, mark, false);
}

function pairsWhereTheyStand(
  leaves: readonly Leaf[],
  marks: readonly DelimiterHit[],
  isMisread: (pair: DelimiterPair) => boolean,
): DelimiterPair[] {
  const pairs: DelimiterPair[] = [];
  let open: DelimiterHit | undefined;
  for (const mark of marks) {
    if (open !== undefined && canStandAt(leaves, mark, false) && !isMisread([open, mark])) {
      pairs.push([open, mark]);
      open = undefined;
    } else if (canStandAt(leaves, mark, true)) open = mark;
  }
  return pairs;
}

function canStandAt(
  leaves: readonly Leaf[],
  { index, offset }: DelimiterHit,
  opens: boolean,
): boolean {
  const { value } = leaves[index].node as Text;
  if (!opens && value[offset + 2] === '%') return false;
  const [above, below] = [leaves[index - 1], leaves[index + 1]];
  const left = value.slice(Math.max(offset - LONGEST_BESIDE, 0), offset);
  const right = value.slice(offset + 2, offset + 2 + LONGEST_BESIDE);
  const behind = `${wordsOf(above).slice(-LONGEST_BESIDE)}${left}`;
  const [before, after, edge] = charsBeside(
    `${behind}%%${right}${wordsOf(below).slice(0, LONGEST_BESIDE)}`,
    behind.length,
  );
  const formatEdge = edgeOfFormat(
    /^\s?$/.test(left) && leavesFormat(leaves[index], above),
    /^\s?$/.test(right) && leavesFormat(leaves[index], below),
  );
  return canStandBetween(before, after, opens, formatEdge ?? edge);
}

function wordsOf(leaf: Leaf | undefined): string {
  if (leaf === undefined) return '';
  return leaf.node.type === 'text' ? leaf.node.value : '\uFFFC';
}

function leavesFormat(leaf: Leaf, neighbor: Leaf | undefined): boolean {
  const shared = neighbor === undefined ? 0 : sharedDepth([leaf, neighbor]);
  return shared < leaf.formats.length;
}

function collectDelimiterHits(
  children: readonly PhrasingContent[],
  mark: '<!--' | '-->',
): DelimiterHit[] {
  return children.flatMap((child, index) =>
    child.type === 'text' ? markOffsets(child, mark).map((offset) => ({ index, offset })) : [],
  );
}

interface InlineNote {
  readonly comment: CommentMdast;
  readonly words: Leaf[];
}

function promoteNotesAmong(
  parent: Phrasing,
  cut: ReadonlySet<Nodes>,
  source: string,
  form: FormSpec,
): void {
  const leaves = leavesOf(parent.children, cut);
  const children = leaves.map(({ node }) => node);
  const isHtml = form === HTML_FORM;
  const between = (from: DelimiterHit, to: DelimiterHit, above: number, below: number) =>
    spaceOutside(
      spaceOutside(leavesBetween(leaves, from, to, source), 0, above, source),
      -1,
      below,
      source,
    );
  const read: (Leaf | InlineNote)[] = [];
  let from: DelimiterHit = { index: 0, offset: 0 };
  let depthAbove = Number.POSITIVE_INFINITY;
  let noteAbove: InlineNote | undefined;
  for (const [open, close] of isHtml
    ? htmlPairsOutsideNotes(leaves, source)
    : percentNotesAmong(leaves, source).pairs) {
    const first = leaves[open.index];
    const last = leaves[close.index];
    const isInOneFormat = standInOneFormat(first, last);
    if (isInOneFormat && !canHoldNote(children, form, open, close)) continue;
    const depth = sharedDepth([first, last]);
    const afterOpen = { index: open.index, offset: open.offset + form.open.length };
    const inside = between(afterOpen, close, depth, depth);
    const words = isHtml ? withoutSpaceAtEdges(inside, source) : [...inside];
    const isEmpty = words.every(({ node }) => node.type === 'text' && node.value.trim() === '');
    const isInFormats = words.every(
      ({ node, formats }) => isWrapping(node) || formats.length > depth,
    );
    if (isEmpty || (isInFormats && isInOneFormat && open.index < close.index)) continue;

    const afterClose = { index: close.index, offset: close.offset + form.close.length };
    const position = positionOfNote(leaves, [open, afterClose], depth, source);
    const above = between(from, open, depthAbove, depth);
    const touchesNote = noteAbove !== undefined && above.length === 0;
    const closeAbove = leaves[from.index];
    const goesOn = touchesNote && standInOneFormat(first, closeAbove);
    if (touchesNote && (goesOn || !hasSpaceBetween(noteAbove?.words.at(-1), words[0]))) {
      const formats = first.formats.slice(0, sharedDepth([first, closeAbove]));
      words.unshift({ node: { type: 'text', value: ' ' }, formats });
    }
    if (noteAbove !== undefined && goesOn) {
      noteAbove.words.push(...words);
      if (noteAbove.comment.position && position) noteAbove.comment.position.end = position.end;
    } else {
      const { sourceForm } = form;
      const comment: CommentMdast = { type: 'comment', children: [], data: { sourceForm } };
      if (position) comment.position = position;
      noteAbove = { comment, words };
      read.push(...above, noteAbove);
    }
    from = afterClose;
    depthAbove = depth;
  }
  if (read.length === 0) return;
  const end = { index: children.length, offset: 0 };
  read.push(...between(from, end, depthAbove, Number.POSITIVE_INFINITY));
  parent.children = treeOf(
    read.flatMap((item) => ('comment' in item ? wordsInNote(item) : [item])),
  );
}

function hasSpaceBetween(above: Leaf | undefined, below: Leaf | undefined): boolean {
  return [
    { leaf: above, edge: -1 },
    { leaf: below, edge: 0 },
  ].some(
    ({ leaf, edge }) => leaf?.node.type === 'text' && /\s/.test(leaf.node.value.at(edge) ?? ''),
  );
}

function positionOfNote(
  leaves: readonly Leaf[],
  [open, afterClose]: readonly [Place, Place],
  depth: number,
  source: string,
): Position | undefined {
  const placeOf = ({ index, offset }: Place, beside: number, isAtEdge: (text: Text) => boolean) => {
    const node = leaves[index].node as Text;
    const isLeft = (format: Format) => !leaves[index + beside]?.formats.includes(format);
    const emptied = isAtEdge(node) ? leaves[index].formats.slice(depth).find(isLeft) : undefined;
    return emptied?.position ?? deriveFragmentPosition(source, node, offset, offset);
  };
  const start = placeOf(open, -1, () => open.offset === 0)?.start;
  const end = placeOf(afterClose, 1, ({ value }) => afterClose.offset === value.length)?.end;
  return start && end ? { start, end } : undefined;
}

function wordsInNote({ comment, words }: InlineNote): Leaf[] {
  const depth = sharedDepth(words);
  const note = comment as unknown as Format;
  return words.map(({ node, formats }) => ({
    node,
    formats: [...formats.slice(0, depth), note, ...formats.slice(depth)],
  }));
}

function isWrapping({ type }: Nodes): boolean {
  return WRAPPING_TYPES.has(type);
}

function nodesBetween(
  children: readonly PhrasingContent[],
  from: DelimiterHit,
  to: DelimiterHit,
  source: string,
): PhrasingContent[] {
  const leaves = children.map((node) => ({ node, formats: [] }));
  return leavesBetween(leaves, from, to, source).map(({ node }) => node);
}

function withoutSpaceAtEdges(leaves: readonly Leaf[], source: string): Leaf[] {
  const trimmed = [...leaves];
  const [first] = trimmed;
  if (first?.node.type === 'text') {
    const { value } = first.node;
    const start = value.length - value.trimStart().length;
    trimmed[0] = {
      ...first,
      node: sliceTextWithProvenance(source, first.node, start, value.length),
    };
  }
  const last = trimmed.at(-1);
  if (last?.node.type === 'text') {
    const end = last.node.value.trimEnd().length;
    trimmed[trimmed.length - 1] = {
      ...last,
      node: sliceTextWithProvenance(source, last.node, 0, end),
    };
  }
  return trimmed.filter(({ node }) => node.type !== 'text' || node.value !== '');
}

function canHoldNote(
  children: readonly PhrasingContent[],
  form: FormSpec,
  open: DelimiterHit,
  close: DelimiterHit,
): boolean {
  if (open.index === close.index) return true;
  const inside = children.slice(open.index + 1, close.index);
  if (inside.some((node) => holdsNote(node, form.sourceForm))) return false;
  return form === HTML_FORM || !spanCrossesLineBreak(children, form, open, close);
}

function spanCrossesLineBreak(
  children: readonly PhrasingContent[],
  spec: FormSpec,
  open: DelimiterHit,
  close: DelimiterHit,
): boolean {
  const openChild = children[open.index] as Text;
  const closeChild = children[close.index] as Text;
  if (openChild.value.indexOf('\n', open.offset + spec.open.length) !== -1) return true;
  if (closeChild.value.lastIndexOf('\n', close.offset) !== -1) return true;
  for (let i = open.index + 1; i < close.index; i++) {
    if (containsLineBreak(children[i])) return true;
  }
  return false;
}

export function containsLineBreak(node: unknown): boolean {
  const typed = node as { type?: string; value?: string; children?: unknown };
  if (typed?.type === 'break') return true;
  if (typed?.type === 'text') return (typed.value ?? '').indexOf('\n') !== -1;
  return Array.isArray(typed?.children) && typed.children.some(containsLineBreak);
}

function holdsNote(node: Nodes | undefined, sourceForm: NoteForm): boolean {
  if (node === undefined) return false;
  if (node.type === 'comment' && node.data?.sourceForm === sourceForm) return true;
  return 'children' in node && node.children.some((child) => holdsNote(child, sourceForm));
}
