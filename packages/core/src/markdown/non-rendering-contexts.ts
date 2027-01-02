import { fromMarkdown } from 'mdast-util-from-markdown';
import { mdx } from 'micromark-extension-mdx';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { unified } from 'unified';
import { createCodeFenceTracker } from '../utils/code-fence-tracker.ts';
import { detailsLineSyntax } from './details-line-micromark.ts';
import { forgivingSyntax } from './forgiving-mdx-syntax.ts';
import { canStandInText, isPercentInWords, notesInUnclearLines } from './hidden-notes.ts';
import {
  type NoteMarks,
  noteLineSyntax,
  noteMarksOf,
  notesAmong,
  pairsInOrder,
} from './note-line-micromark.ts';
import { protectParserSource } from './parser-reservations.ts';
import { singleDollarFormulas } from './single-dollar-math-promoter.ts';
import { singlePassSyntax } from './single-pass-text-syntax.ts';
import { remarkWikiLink } from './wiki-link-micromark.ts';

export type { PairOf } from './note-line-micromark.ts';
export {
  canStandInText,
  createCodeFenceTracker,
  isPercentInWords,
  notesAmong,
  notesInUnclearLines,
  pairsInOrder,
  singleDollarFormulas,
};

export interface MaskableLine {
  text: string;
  start: number;
}

interface MaskedText {
  readonly text: string;
  masked: string;
  maskedTo: number;
}

function maskRange(out: MaskedText, start: number, end: number): void {
  out.masked += out.text.slice(out.maskedTo, start) + ' '.repeat(end - start);
  out.maskedTo = end;
}

function maskedResult(out: MaskedText): string {
  return out.masked + out.text.slice(out.maskedTo);
}

function rawTagAt(line: string, start: number): 'pre' | 'code' | null {
  if (line[start] !== '<') return null;
  for (const tag of ['pre', 'code'] as const) {
    if (line.slice(start, start + tag.length + 1).toLowerCase() !== `<${tag}`) continue;
    const boundary = line[start + tag.length + 1];
    if (boundary === '>' || boundary === '/' || boundary === ' ' || boundary === '\t') return tag;
  }
  return null;
}

function htmlTagEnd(line: string, start: number): number | null {
  let quote: '"' | "'" | null = null;
  for (let i = start; i < line.length; i++) {
    const char = line[i];
    if (quote !== null) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return i + 1;
    }
  }
  return null;
}

function rawClosingTagEnd(line: string, start: number, tag: 'pre' | 'code'): number | null {
  const match = new RegExp(`</${tag}\\s*>`, 'i').exec(line.slice(start));
  return match?.index === undefined ? null : start + match.index + match[0].length;
}

function backtickRunEndsByLength(line: string): Map<number, number[]> {
  const endsByLength = new Map<number, number[]>();
  for (const run of line.matchAll(/`+/g)) {
    const length = run[0].length;
    const end = run.index + length;
    const ends = endsByLength.get(length);
    if (ends === undefined) endsByLength.set(length, [end]);
    else ends.push(end);
  }
  return endsByLength;
}

function firstAfter(sorted: readonly number[], after: number): number | null {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle] <= after) low = middle + 1;
    else high = middle;
  }
  return low < sorted.length ? sorted[low] : null;
}

export function inlineCodeEndScanner(line: string): (start: number) => number | null {
  let runEndsByLength: Map<number, number[]> | undefined;
  return (start) => {
    if (line[start] !== '`') return null;
    let openEnd = start + 1;
    while (line[openEnd] === '`') openEnd += 1;
    runEndsByLength ??= backtickRunEndsByLength(line);
    const ends = runEndsByLength.get(openEnd - start);
    return (ends === undefined ? null : firstAfter(ends, openEnd)) ?? openEnd;
  };
}

function forwardSearch(find: (from: number) => number): (from: number) => number {
  let searchedFrom = Number.POSITIVE_INFINITY;
  let found = -1;
  return (from) => {
    if (from < searchedFrom || (found !== -1 && found < from)) {
      found = find(from);
      searchedFrom = from;
    }
    return found;
  };
}

const CODE_PLACEHOLDER = '\uFFFC';
const HTML_COMMENT_CLOSER = /--!?>/g;
const HTML_COMMENT_OPENER = '<!--';
const OPENER_READ_AS_TEXT = ';!--';
const SPAN_OPENER = /[`$<[{\\]/g;

const FENCE_TOKENS: ReadonlySet<string> = new Set(['codeFencedFence', 'mathFlowFence']);
const CODE_FENCE = 'codeFenced';
const ESCAPE = 'characterEscape';
const LINK = 'link';
const TEXT_EXPRESSION = 'mdxTextExpression';
const CODE_TOKENS: ReadonlySet<string> = new Set([
  CODE_FENCE,
  ESCAPE,
  TEXT_EXPRESSION,
  'codeText',
  'definition',
  'gfmFootnoteCall',
  'gfmFootnoteDefinitionLabel',
  'image',
  'mathFlow',
  'mathText',
  'mdxFlowExpression',
  'mdxJsxFlowTag',
  'mdxJsxTextTag',
  'reference',
  'resource',
  'wikiLink',
  'wikiLinkEmbed',
]);
const TEXT_BLOCK_TOKENS: ReadonlySet<string> = new Set([
  'atxHeadingText',
  'setextHeadingText',
  'tableContent',
]);
const LABEL_TOKENS: ReadonlySet<string> = new Set([
  'definitionTitle',
  'mdxJsxFlowTagAttribute',
  'mdxJsxTextTagAttribute',
  'resourceTitle',
  'wikiLinkAlias',
]);
const CODE_ATTRIBUTE = /TagAttribute(?:(?:chart|formula|href|poster|src)\b|[^="']*=\s*\{)/;
export const ROOT_EDGE = '\u2029';
export const EDGE = '\u2028';
const TEXT_BREAK_TOKENS: ReadonlySet<string> = new Set([
  LINK,
  'literalAutolink',
  'tableCellDivider',
]);
const MAY_SPLIT_TEXT = /<(?:br|@)|(?<!\s)\*|\*(?!\s)|(?<!~)~{1,2}(?!~)|(?<!\w)_|_(?!\w)/;

const { micromarkExtensions: PAGE_SYNTAX = [] } = unified()
  .use(remarkGfm)
  .use(remarkMath, { singleDollarTextMath: false })
  .use(remarkWikiLink)
  .freeze()
  .data();

interface TokenSpan {
  readonly type: string;
  readonly start: { readonly offset: number; readonly line: number };
  readonly end: { readonly offset: number };
}

export interface TextRange {
  readonly start: number;
  readonly end: number;
}

interface CodeRange extends TextRange {
  readonly fenced: boolean;
  readonly runsOut: boolean;
}

interface TypedRange extends TextRange {
  readonly type: string;
}

function inlineRange(start: number, end: number): CodeRange {
  return { start, end, fenced: false, runsOut: false };
}

function byStart(left: TextRange, right: TextRange): number {
  return left.start - right.start;
}

export function replaceRanges<Range extends TextRange>(
  source: string,
  ranges: readonly Range[],
  replace: (text: string, range: Range, before: string) => string,
): string {
  let out = '';
  let at = 0;
  for (const range of ranges) {
    if (range.end <= at) continue;
    out += source.slice(at, range.start);
    out += replace(source.slice(Math.max(at, range.start), range.end), range, out);
    at = range.end;
  }
  return out + source.slice(at);
}

function backtickSpans(text: string, offset: number): CodeRange[] {
  const runEndsByLength = backtickRunEndsByLength(text);
  const spans: CodeRange[] = [];
  let at = 0;
  for (const { 0: run, index } of text.matchAll(/`+/g)) {
    if (index < at) continue;
    const end = firstAfter(runEndsByLength.get(run.length) ?? [], index + run.length);
    if (end === null) continue;
    spans.push(inlineRange(offset + index, offset + end));
    at = end;
  }
  return spans;
}

export const LINK_PARTS_READ_WITHOUT_A_LINK = {
  reference() {},
  referenceString() {},
  resourceDestinationString() {},
  resourceTitleString() {},
};

function textBreaksOf(range: TypedRange): TypedRange[] {
  if (range.type !== LINK) return [range];
  return [
    { ...range, end: range.start + 1 },
    { ...range, start: range.end - 1 },
  ];
}

function singleDollarMathIn(source: string, tokens: readonly TypedRange[]): CodeRange[] {
  if (!source.includes('$')) return [];
  const text = replaceRanges(
    source,
    tokens.flatMap(textBreaksOf).sort(byStart),
    (covered, { type }) =>
      type === ESCAPE || type === TEXT_EXPRESSION
        ? covered.replaceAll('$', '\n')
        : '\n'.repeat(covered.length),
  );
  const ranges: CodeRange[] = [];
  let lineStart = 0;
  for (const line of text.split('\n')) {
    const firstDollar = line.indexOf('$');
    const mayEndAt = firstDollar === -1 ? -1 : line.slice(firstDollar).search(MAY_SPLIT_TEXT);
    const certainTo = mayEndAt === -1 ? line.length : firstDollar + mayEndAt;
    for (const { start, end } of singleDollarFormulas(line)) {
      if (end > certainTo) break;
      ranges.push(inlineRange(lineStart + start, lineStart + end));
    }
    lineStart += line.length + 1;
  }
  return ranges;
}

export const noteMarksIn = (source: string): NoteMarks => noteMarksOf(protectParserSource(source));

export function readMarkdownProse(source: string): { text: string; labels: TextRange[] } {
  const noteMarks = noteMarksIn(source);
  const edgeAt = new Map<number, string>();
  const addEdge = (at: number, edge: string) => {
    if (edge === ROOT_EDGE || !edgeAt.has(at)) edgeAt.set(at, edge);
  };
  const labels: TextRange[] = [];
  const imageStarts = new Map<number, number>();
  const code = codeRangesIn(source, noteMarks, ({ type, start, end }, line) => {
    if (type === 'paragraph') {
      const isOnPage = start === 0 || source[start - 1] === '\n';
      const edge = isOnPage && !noteMarks.pairedWithWords.has(line) ? ROOT_EDGE : EDGE;
      addEdge(start - 1, edge);
      addEdge(end, edge);
    } else if (TEXT_BLOCK_TOKENS.has(type)) addEdge(start - 1, EDGE);
    else if (type === 'image') imageStarts.set(end, start);
    else if (type === 'resource' || type === 'reference') {
      const image = imageStarts.get(end);
      if (image !== undefined) labels.push({ start: image, end: start });
    } else if (LABEL_TOKENS.has(type)) {
      const isCode = CODE_ATTRIBUTE.test(type + source.slice(start, end));
      if (!isCode) labels.push({ start, end });
    }
  });
  const prose = replaceRanges(source, code, hidden);
  const edges = Array.from(edgeAt, ([start, edge]) => ({ start, end: start + 1, edge }));
  return { text: replaceRanges(prose, edges.sort(byStart), (_, { edge }) => edge), labels };
}

function codeRangesIn(
  source: string,
  noteMarks = noteMarksIn(source),
  onToken?: (token: TypedRange, line: number) => void,
): CodeRange[] {
  const tokens: TypedRange[] = [];
  let lastFence = -1;
  fromMarkdown(protectParserSource(source.replaceAll(HTML_COMMENT_OPENER, OPENER_READ_AS_TEXT)), {
    extensions: singlePassSyntax([
      ...PAGE_SYNTAX.flat(),
      mdx(),
      noteLineSyntax(noteMarks),
      detailsLineSyntax(noteMarks),
    ]).map(forgivingSyntax),
    mdastExtensions: [
      {
        beforeEnter({ type, start, end }: TokenSpan) {
          if (FENCE_TOKENS.has(type)) lastFence = start.offset;
          const token = { type, start: start.offset, end: end.offset };
          if (CODE_TOKENS.has(type) || TEXT_BREAK_TOKENS.has(type)) tokens.push(token);
          onToken?.(token, start.line);
        },
        enter: LINK_PARTS_READ_WITHOUT_A_LINK,
        exit: LINK_PARTS_READ_WITHOUT_A_LINK,
      },
    ],
  });
  const code = tokens.flatMap(({ type, start, end }): CodeRange[] => {
    if (TEXT_BREAK_TOKENS.has(type)) return [];
    if (type === TEXT_EXPRESSION) return backtickSpans(source.slice(start, end), start);
    const runsOut = start === lastFence && source.slice(end).trim() === '';
    return [{ start, end, fenced: type === CODE_FENCE, runsOut }];
  });
  return [...code, ...singleDollarMathIn(source, tokens)].sort(byStart);
}

function htmlCommentEnd(text: string, from: number): number {
  HTML_COMMENT_CLOSER.lastIndex = from;
  const closer = HTML_COMMENT_CLOSER.exec(text);
  return closer === null ? -1 : closer.index + closer[0].length;
}

function leavesHtmlCommentOpen(text: string, openBefore: boolean): boolean {
  let open = openBefore;
  let at = 0;
  while (true) {
    if (open) {
      at = htmlCommentEnd(text, at);
      if (at === -1) return true;
      open = false;
    }
    const opener = text.indexOf(HTML_COMMENT_OPENER, at);
    if (opener === -1) return false;
    at = opener + HTML_COMMENT_OPENER.length;
    open = true;
  }
}

function hidden(text: string): string {
  return text.replace(/[^\n]/g, CODE_PLACEHOLDER);
}

function withoutCode(source: string, ranges: readonly CodeRange[], inComment: boolean): string {
  return replaceRanges(source, ranges, (code, { runsOut }, before) => {
    if (!runsOut) return hidden(code);
    return leavesHtmlCommentOpen(before, inComment)
      ? code.replace(HTML_COMMENT_CLOSER, hidden)
      : code;
  });
}

export function maskMarkdownCode(source: string, startsInHtmlComment = false): string {
  const code = codeRangesIn(source);
  if (!startsInHtmlComment) return withoutCode(source, code, false);
  const withoutFences = withoutCode(
    source,
    code.filter(({ fenced }) => fenced),
    true,
  );
  const commentEnd = htmlCommentEnd(withoutFences, 0);
  if (commentEnd === -1) return withoutFences;
  const comment = withoutFences.slice(0, commentEnd).replace(SPAN_OPENER, CODE_PLACEHOLDER);
  const afterComment = comment + source.slice(commentEnd);
  return withoutCode(afterComment, codeRangesIn(afterComment), true);
}

const PERCENT_RUN = /(\\?)(%{2,})/g;
const AMOUNT_BETWEEN_MARKS = /%%\d[\d.,]*%%/;
const COMMENT_IN_LINE = /<!--.*?(?:--!?>|$)|\{\s*\/\*.*?(?:\*\/\s*\}|$)/g;

function percentRuns(text: string): RegExpExecArray[] {
  return Array.from(text.matchAll(PERCENT_RUN));
}

export function canPairNotesOtherwise(component: string): boolean {
  if (percentRuns(component).length < 2) return false;
  const code = codeRangesIn(component);
  const bodyStart = code[0]?.start === 0 ? code[0].end : 0;
  const body = component.slice(bodyStart, component.lastIndexOf('</'));
  const runs = percentRuns(body);
  const escaped = runs.filter(([, backslash]) => backslash !== '');
  if (runs.length < 2 || escaped.length === runs.length) return false;
  if (runs.some(([, , signs]) => signs.length > 2)) return true;
  if (runs.length === 2) return false;
  const isOneTooMany = runs.length % 2 === 1;
  const holdsAmount =
    AMOUNT_BETWEEN_MARKS.test(body) || runs.some(({ index }) => isPercentInWords(body, index));
  const codeInBody = code.filter(({ start }) => start >= bodyStart);
  const readFirst = [
    ...codeInBody.map(({ start, end }) => component.slice(start, end)),
    ...(body.match(COMMENT_IN_LINE) ?? []),
  ];
  const coversHalfANote = readFirst.some((text) => percentRuns(text).length % 2 === 1);
  return isOneTooMany || escaped.length > 0 || holdsAmount || coversHalfANote;
}

function firstRawTagFrom(text: string, from: number): number {
  for (let i = from; i < text.length; i++) {
    if (rawTagAt(text, i) !== null) return i;
  }
  return -1;
}

export function maskNonRenderingContextLines(lines: MaskableLine[]): MaskableLine[] {
  const inFence = createCodeFenceTracker();
  let inComment = false;
  let rawTag: 'pre' | 'code' | null = null;

  return lines.map(({ text, start }) => {
    if (rawTag === null && !inComment) {
      const fenced = inFence(text);
      if (fenced) {
        return { text: ' '.repeat(text.length), start };
      }
    }

    const out: MaskedText = { text, masked: '', maskedTo: 0 };
    const commentStartFrom = forwardSearch((from) => text.indexOf('<!--', from));
    const rawStartFrom = forwardSearch((from) => firstRawTagFrom(text, from));
    const inlineCodeStartFrom = forwardSearch((from) => text.indexOf('`', from));
    const inlineCodeEndAt = inlineCodeEndScanner(text);
    let cursor = 0;
    while (cursor < text.length) {
      if (inComment) {
        const close = text.indexOf('-->', cursor);
        const end = close < 0 ? text.length : close + 3;
        maskRange(out, cursor, end);
        cursor = end;
        if (close < 0) break;
        inComment = false;
        continue;
      }
      if (rawTag !== null) {
        const end = rawClosingTagEnd(text, cursor, rawTag);
        maskRange(out, cursor, end ?? text.length);
        if (end === null) break;
        cursor = end;
        rawTag = null;
        continue;
      }

      const commentStart = commentStartFrom(cursor);
      const rawStart = rawStartFrom(cursor);
      const nextRawTag = rawStart < 0 ? null : rawTagAt(text, rawStart);
      const inlineCodeStart = inlineCodeStartFrom(cursor);
      const firstHtmlStart =
        commentStart < 0
          ? rawStart
          : rawStart < 0
            ? commentStart
            : Math.min(commentStart, rawStart);
      if (inlineCodeStart >= 0 && (firstHtmlStart < 0 || inlineCodeStart < firstHtmlStart)) {
        cursor = inlineCodeEndAt(inlineCodeStart) ?? inlineCodeStart + 1;
        continue;
      }
      if (commentStart < 0 && rawStart < 0) break;
      if (commentStart >= 0 && (rawStart < 0 || commentStart < rawStart)) {
        const close = text.indexOf('-->', commentStart + 4);
        const end = close < 0 ? text.length : close + 3;
        maskRange(out, commentStart, end);
        cursor = end;
        inComment = close < 0;
        if (inComment) break;
        continue;
      }

      const openEnd = htmlTagEnd(text, rawStart);
      if (openEnd === null || nextRawTag === null) break;
      const closeEnd = rawClosingTagEnd(text, openEnd, nextRawTag);
      const end = closeEnd ?? text.length;
      maskRange(out, rawStart, end);
      cursor = end;
      rawTag = closeEnd === null ? nextRawTag : null;
      if (rawTag !== null) break;
    }
    return { text: maskedResult(out), start };
  });
}

export function maskNonRenderingContexts(source: string): string {
  const lines: MaskableLine[] = [];
  let start = 0;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    if (ch === '\n') {
      lines.push({ text: source.slice(start, i), start });
      start = i + 1;
    } else if (ch === '\r') {
      lines.push({ text: source.slice(start, i), start });
      if (source[i + 1] === '\n') i += 1;
      start = i + 1;
    }
  }
  lines.push({ text: source.slice(start), start });

  const masked = maskNonRenderingContextLines(lines);
  let out = '';
  let copiedTo = 0;
  for (const [index, line] of masked.entries()) {
    if (line.text === lines[index].text) continue;
    out += source.slice(copiedTo, line.start) + line.text;
    copiedTo = line.start + line.text.length;
  }
  return out + source.slice(copiedTo);
}

export function isNonRenderingRange(
  source: string,
  maskedSource: string,
  start: number,
  end: number,
): boolean {
  if (end <= start) return false;
  const original = source.slice(start, end);
  if (original.trim().length === 0) return false;
  return maskedSource.slice(start, end).trim().length === 0;
}
