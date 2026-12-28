import type { Blockquote, Paragraph, PhrasingContent, Root, Text } from 'mdast';
import type { MdxJsxAttribute, MdxJsxFlowElement } from 'mdast-util-mdx';
import type { VFile } from 'vfile';
import { unescapeLinkDestination } from './angle-destination-escapes.ts';
import { endsLine, type HiddenNote, hiddenNotesIn, type Piece, pieceAt } from './hidden-notes.ts';
import { visitMdast } from './mdast-visit.ts';
import { makePosition, sliceTextWithProvenance } from './promoter-position.ts';

type CalloutType =
  | 'note'
  | 'tip'
  | 'important'
  | 'warning'
  | 'caution'
  | 'abstract'
  | 'info'
  | 'todo'
  | 'success'
  | 'question'
  | 'failure'
  | 'danger'
  | 'bug'
  | 'example'
  | 'quote';

const TYPE_ALIAS_MAP: Readonly<Record<string, CalloutType>> = {
  note: 'note',
  tip: 'tip',
  important: 'important',
  warning: 'warning',
  caution: 'caution',
  abstract: 'abstract',
  info: 'info',
  todo: 'todo',
  success: 'success',
  question: 'question',
  failure: 'failure',
  danger: 'danger',
  bug: 'bug',
  example: 'example',
  quote: 'quote',
  summary: 'abstract',
  tldr: 'abstract',
  check: 'success',
  done: 'success',
  help: 'question',
  faq: 'question',
  fail: 'failure',
  missing: 'failure',
  error: 'danger',
  cite: 'quote',
  idea: 'tip',
  hint: 'tip',
  warn: 'warning',
  attention: 'warning',
};

const OPENER_RE = /\[!(\w+)\]([+-]?)([^\r\n]*)/y;

const AUTHORED_TYPE_RE = /^[>\s]*\[!(\w+)\]/;

export function calloutTypeOf(authored: string): CalloutType {
  const type = authored.toLowerCase();
  return Object.hasOwn(TYPE_ALIAS_MAP, type) ? TYPE_ALIAS_MAP[type] : 'note';
}

export function calloutTypeToken(type: string, sourceRaw: unknown): string {
  const authored =
    typeof sourceRaw === 'string' ? AUTHORED_TYPE_RE.exec(sourceRaw)?.[1] : undefined;
  if (authored && calloutTypeOf(authored) === type.toLowerCase()) return authored;
  return type.toUpperCase();
}

function calloutAttributes(rawType: string, fold: string, title: string): MdxJsxAttribute[] {
  const type = calloutTypeOf(rawType);
  const attrs: MdxJsxAttribute[] = [{ type: 'mdxJsxAttribute', name: 'type', value: type }];
  if (title) attrs.push({ type: 'mdxJsxAttribute', name: 'title', value: title });
  if (rawType.toLowerCase() !== type) {
    attrs.push({ type: 'mdxJsxAttribute', name: 'data-authored-as', value: rawType });
  }
  if (fold) {
    attrs.push(
      { type: 'mdxJsxAttribute', name: 'collapsible', value: null },
      {
        type: 'mdxJsxAttribute',
        name: 'defaultOpen',
        value: fold === '+' ? null : { type: 'mdxJsxAttributeValueExpression', value: 'false' },
      },
    );
  }
  return attrs;
}

const LINE_END_RE = /\r\n|\n|\r/;

const TITLE_LINE_RE = /[^\r\n]*(?:\r\n?|\n)[ \t>]*/y;

const QUOTED_LINE_START_RE = /(?<=[\r\n])[ \t>]+/g;

interface TitleLine {
  readonly source: string;
  readonly end: number;
}

function belowTitle(nodes: PhrasingContent[], title: TitleLine): PhrasingContent[] | null {
  const crossing = nodes.findIndex((node) =>
    node.type === 'text' ? LINE_END_RE.test(node.value) : endsLine(node),
  );
  if (crossing === -1) return null;
  return [...secondHalf(nodes[crossing], title), ...nodes.slice(crossing + 1)];
}

function secondHalfWith(
  children: PhrasingContent[],
  node: PhrasingContent,
  source: string,
): PhrasingContent[] {
  if (node.type !== 'mdxJsxTextElement') {
    return children.length > 0 ? [{ ...node, children } as PhrasingContent] : [];
  }
  const end = node.position?.end.offset ?? 0;
  return [...children, textFromSource(source, source.lastIndexOf('</', end - 1), end)];
}

function secondHalf(node: PhrasingContent, title: TitleLine): PhrasingContent[] {
  if (node.type === 'break') return [];
  if ('children' in node) {
    const children = belowTitle(node.children, title);
    if (children) return secondHalfWith(children, node, title.source);
  }
  if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'inlineMath') {
    const lineEnd = LINE_END_RE.exec(node.value);
    const start = lineEnd ? lineEnd.index + lineEnd[0].length : 0;
    if (start === node.value.length) return [];
    return node.type === 'text'
      ? [sliceTextWithProvenance(title.source, node, start, node.value.length)]
      : [{ ...node, value: node.value.slice(start) }];
  }
  const end = node.position?.end.offset ?? title.end;
  return [textFromSource(title.source, title.end, end)];
}

function textFromSource(source: string, start: number, end: number): Text {
  const written = source.slice(start, end).replace(QUOTED_LINE_START_RE, '');
  return {
    type: 'text',
    value: unescapeLinkDestination(written),
    position: makePosition(source, start, end),
  };
}

interface TitleCut {
  readonly titleEnd: number | undefined;
  readonly below: PhrasingContent[];
}

function startWithElement(pieces: readonly Piece[], note: HiddenNote): number {
  const { node, start, end, pieces: inner } = pieces[pieceAt(pieces, note.start)];
  if (start === note.start || node.type === 'text') return note.start;
  const runsOutOf = node.type === 'mdxJsxTextElement' && end < note.end;
  return runsOutOf ? start : startWithElement(inner, note);
}

function cutAt(pieces: readonly Piece[], place: number, source: string): TitleCut {
  const index = pieceAt(pieces, place);
  const { node, start, pieces: inner } = pieces[index];
  const after = pieces.slice(index + 1).map((piece) => piece.node);
  if (start < place && node.type !== 'text') {
    const { titleEnd, below } = cutAt(inner, place, source);
    return { titleEnd, below: [...secondHalfWith(below, node, source), ...after] };
  }
  const rest =
    node.type === 'text'
      ? sliceTextWithProvenance(source, node, place - start, node.value.length)
      : node;
  return { titleEnd: rest.position?.start.offset, below: [rest, ...after] };
}

function fromNoteOverLineEnd(
  nodes: readonly PhrasingContent[],
  source: string,
): { titleEnd: number; below: PhrasingContent[] } | null {
  const { words, pieces, likelyNotes } = hiddenNotesIn(nodes, source);
  const lineEnd = words.search(LINE_END_RE);
  const ranges = likelyNotes
    .map((note) => ({ start: startWithElement(pieces, note), end: note.end }))
    .sort((a, b) => b.start - a.start);
  let place = lineEnd;
  for (const { start, end } of ranges) {
    if (start < place && end > place) place = start;
  }
  if (place === lineEnd) return null;
  const { titleEnd, below } = cutAt(pieces, place, source);
  return titleEnd === undefined ? null : { titleEnd, below };
}

function readCallout(quote: Blockquote, source: string): MdxJsxFlowElement | null {
  const [paragraph, ...blocks] = quote.children;
  if (paragraph?.type !== 'paragraph') return null;
  const [marker] = paragraph.children;
  const start = paragraph.position?.start;
  if (marker?.type !== 'text' || start?.offset === undefined) return null;
  OPENER_RE.lastIndex = start.offset;
  const opener = OPENER_RE.exec(source);
  if (!opener || !marker.value.startsWith(`[!${opener[1]}]`)) return null;

  const [, rawType, fold, tail] = opener;
  TITLE_LINE_RE.lastIndex = start.offset;
  const lineEnd = TITLE_LINE_RE.test(source) ? TITLE_LINE_RE.lastIndex : source.length;
  const note = /%%|</.test(tail) ? fromNoteOverLineEnd(paragraph.children, source) : null;
  const { titleEnd, below } = note ?? {
    titleEnd: lineEnd,
    below: belowTitle(paragraph.children, { source, end: lineEnd }) ?? [],
  };
  const title = tail.slice(0, titleEnd - (OPENER_RE.lastIndex - tail.length)).trim();
  const body: Paragraph = { ...paragraph, children: below };
  const isMarkerAlone = below.length === 0;
  const beginsRightBelow =
    blocks[0]?.type === 'paragraph' && blocks[0].position?.start.line === start.line + 1;
  const end = paragraph.position?.end.offset;
  if (!isMarkerAlone && end !== undefined) {
    body.position = makePosition(source, titleEnd, end);
  }
  return {
    type: 'mdxJsxFlowElement',
    name: 'GFMCallout',
    attributes: calloutAttributes(rawType, fold, title),
    children: isMarkerAlone && (title || beginsRightBelow) ? blocks : [body, ...blocks],
    position: quote.position,
  };
}

export function calloutTransformerPlugin() {
  return (tree: Root, file: VFile) => {
    const source = typeof file.value === 'string' ? file.value : '';

    visitMdast(tree, 'blockquote', (node, index, parent) => {
      const callout = readCallout(node, source);
      if (callout === null || parent === undefined || index === undefined) return;
      node.children = callout.children;
      (parent.children as unknown[])[index] = callout;
    });
  };
}
