import type { Blockquote, Nodes } from 'mdast';
import type { State } from 'mdast-util-to-markdown';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '../constants/document-open.ts';
import { parseMarkdownToMdast } from './pipeline.ts';

type Spacing = NonNullable<NonNullable<Blockquote['data']>['sourceMarkerSpacings']>[number];

const MAX_WIDTH_OF_ONE_LINE = 4;
const MAX_SHARED_WIDTH = 16;
const MAX_SPACES_BEFORE_TEXT = 100;

interface QuoteWriter {
  readonly isInsideQuote: boolean;
  readonly writeInner: (quote: Blockquote) => string;
  readonly mapLines: State['indentLines'];
}

function spacingsOf(quote: Blockquote): readonly Spacing[] {
  return quote.data?.sourceMarkerSpacings ?? [];
}

function widthOf(spacing: Spacing | undefined): number {
  if (typeof spacing === 'number') return Math.max(spacing, 0);
  return spacing === 'none' ? 0 : 1;
}

function usualWidth(spacing: Spacing | undefined): number {
  return Math.min(widthOf(spacing), 1);
}

function sharedWidthOf(spacings: readonly Spacing[]): number {
  const widths = spacings.flatMap((spacing) => (spacing === 'lazy' ? [] : [widthOf(spacing)]));
  const ofMostLines = widths.toSorted((a, b) => a - b)[Math.floor((widths.length - 1) / 2)] ?? 1;
  const shared = Math.min(widths[0] ?? 1, ofMostLines);
  return shared > (spacings.length < 2 ? MAX_WIDTH_OF_ONE_LINE : MAX_SHARED_WIDTH) ? 1 : shared;
}

function withWidth(line: string, width: number): string {
  if (line === '') return '>';
  const canTouchMarker = !/^[ \t]/.test(line);
  return `>${' '.repeat(canTouchMarker ? width : Math.max(width, 1))}${line}`;
}

function withSpacingAsRead(line: string, spacing: Spacing | undefined): string {
  if (line.trim() === '') return withWidth(line, Math.min(widthOf(spacing), MAX_SHARED_WIDTH));
  if (spacing === 'lazy') return /^ *>/.test(line) ? `> ${line}` : line;
  const text = line.replace(/^ +/, '');
  const mostSpaces = line.length - text.length + MAX_SPACES_BEFORE_TEXT;
  return `>${' '.repeat(Math.min(widthOf(spacing), mostSpaces))}${text}`;
}

function dedented(source: string, most: number): string {
  const [opener, ...lines] = source.split('\n');
  const shared = lines
    .filter((line) => line.trim() !== '')
    .reduce((least, line) => Math.min(least, line.search(/[^ ]/)), most);
  return [opener, ...lines.map((line) => line.slice(shared))].join('\n');
}

function withDedentedSources<Held extends Nodes>(
  held: Held,
  width: number,
  isIndentOnly: (source: string) => boolean,
): Held {
  const rewritten = (source: string) =>
    isIndentOnly(source) ? dedented(source, width - 1) : source;
  if (held.type === 'rawMdxFallback') return { ...held, value: rewritten(held.value) };
  if (held.type === 'mdxJsxFlowElement' && held.data?.sourceRaw) {
    return { ...held, data: { ...held.data, sourceRaw: rewritten(held.data.sourceRaw) } };
  }
  if (!('children' in held)) return held;
  const children = held.children.map((child) =>
    child.type === 'blockquote' ? child : withDedentedSources(child, width, isIndentOnly),
  );
  return { ...held, children } as Held;
}

function opensWithFence(source: string): boolean {
  return !source.startsWith('<');
}

function onlyQuoteIn(markdown: string): Blockquote | null {
  try {
    const [quote, ...rest] = parseMarkdownToMdast(markdown).children;
    return quote?.type === 'blockquote' && rest.length === 0 ? quote : null;
  } catch {
    return null;
  }
}

function lazily<Value>(make: () => Value): () => Value {
  let made: { readonly value: Value } | undefined;
  return () => {
    made ??= { value: make() };
    return made.value;
  };
}

export function writeQuote(quote: Blockquote, writer: QuoteWriter): string {
  const { isInsideQuote, writeInner, mapLines } = writer;
  const spacings = spacingsOf(quote);
  const sharedWidth = sharedWidthOf(spacings);
  const withMarkers = (
    inner: string,
    mark: (line: string, spacing: Spacing | undefined) => string,
  ) => {
    let written = 0;
    const text = mapLines(inner, (line) =>
      mark(line, line.trim() === '' ? spacings[0] : spacings[written++]),
    );
    return { text, written };
  };
  const inUsualWidth = (line: string, spacing: Spacing | undefined) =>
    withWidth(line, usualWidth(spacing));
  const inSharedWidth = (line: string) => withWidth(line, sharedWidth);

  const evenInner = writeInner(
    sharedWidth > 1 ? withDedentedSources(quote, sharedWidth, () => true) : quote,
  );
  const evenly = withMarkers(evenInner, sharedWidth > 1 ? inSharedWidth : inUsualWidth).text;
  if (isInsideQuote) return evenly;

  const inner = sharedWidth > 1 ? writeInner(quote) : evenInner;
  const lineByLine = withMarkers(inner, withSpacingAsRead);
  const usual = sharedWidth > 1 ? withMarkers(inner, inUsualWidth).text : evenly;

  const widest = spacings.map(widthOf).reduce((width, other) => Math.max(width, other), 1);
  const contentOf = (held: Blockquote) =>
    writeInner(withDedentedSources(held, widest, opensWithFence));
  const contentReadFrom = (markdown: string) => {
    const read = markdown.length > DOCUMENT_OPEN_BYTE_LIMIT ? null : onlyQuoteIn(markdown);
    return read && contentOf(read);
  };
  const content = lazily(() => contentOf(quote));
  const contentAsUsual = lazily(() => contentReadFrom(usual));
  const hasLinesAsRead = lineByLine.written === spacings.length;
  for (const candidate of hasLinesAsRead ? [lineByLine.text, evenly] : [evenly]) {
    if (candidate === usual) return usual;
    const read = contentReadFrom(candidate);
    if (read !== null && (read === content() || read === contentAsUsual())) return candidate;
  }
  return contentAsUsual() === null ? evenly : usual;
}
