import type { Nodes } from 'mdast';
import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { WRAPPING_TYPES } from './comment-promoter.ts';
import { splitDocumentHeadBom } from './doc-edge-blank-runs.ts';
import {
  EDGE,
  noteMarksIn,
  notesInUnclearLines,
  ROOT_EDGE,
  readMarkdownProse,
  replaceRanges,
  type TextRange,
} from './non-rendering-contexts.ts';
import { splitPage } from './parse-with-fallback.ts';
import { parseMarkdownToMdast } from './pipeline.ts';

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

function notesIn(node: Nodes, offset: number, isInPiece = false): TextRange[] {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  const children: readonly Nodes[] = 'children' in node ? node.children : [];
  const ofPieces = positionsOfPieces(children);
  const inside = children.flatMap((child) =>
    notesIn(child, offset, isInPiece || ofPieces.has(child.position)),
  );
  if (!isNote(node) || start === undefined || end === undefined) return inside;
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

function notesReadByEditor(page: string, notesBesideWords: readonly TextRange[]): TextRange[] {
  const pieces = splitPage(page, (source, definitions) => ({
    root: parseMarkdownToMdast(definitions + source),
    definitions: definitions.length,
  }));
  const pairedOtherwise = new Set(notesBesideWords.flatMap(({ start, end }) => [start, end]));
  return pieces.flatMap((piece) => {
    if (piece.type !== 'read') return [];
    const { root, definitions } = piece.result;
    return notesIn(root, piece.start - definitions).filter(
      ({ start, end }) =>
        start >= piece.start &&
        (pieces.length === 1 || !(pairedOtherwise.has(start) || pairedOtherwise.has(end))),
    );
  });
}

export function withoutMarkdownComments(markdown: string): string {
  if (!markdown.includes('%%') && !markdown.includes('<!--')) return markdown;
  const { source } = splitDocumentHeadBom(stripFrontmatter(markdown).body);
  const { notesBesideWords, notesInOrder, amounts } = noteMarksIn(source);
  const byStart = (a: TextRange, b: TextRange) => a.start - b.start;
  const comments = [...notesReadByEditor(source, notesBesideWords), ...notesBesideWords].sort(
    byStart,
  );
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
  const left = replaceRanges(written, comments.toSorted(byStart), (note) =>
    note.replaceAll('%', ' '),
  );
  comments.push(...notesInUnclearLines(written, left).map(([start, end]) => ({ start, end })));

  let shown = markdown.slice(0, markdown.length - source.length);
  let from = 0;
  const inOrder = comments.sort((a, b) => a.start - b.start);
  for (let nth = 0; nth < inOrder.length; nth += 1) {
    let { start, end } = inOrder[nth];
    while (
      nth + 1 < inOrder.length &&
      inOrder[nth + 1].start <= (endOfMatch(SPACES, source, end) ?? end)
    ) {
      nth += 1;
      end = Math.max(end, inOrder[nth].end);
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
