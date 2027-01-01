import type { Nodes, Root } from 'mdast';
import {
  angleDestinationEscapesBackslashBefore,
  angleDestinationReproducesEscapeOf,
  isAsciiPunctuation,
} from './angle-destination-escapes.ts';
import { BACKSLASH_ESCAPE_PUA_MARK, encodeBackslashEscapes } from './backslash-escape-guard.ts';
import {
  findCode,
  findFencedRegions,
  findInlineCodeRegions,
  isInsideFence,
  isTableDelimiterRow,
} from './fence-regions.ts';
import { closedHtmlComments } from './html-comments.ts';
import { visitMdastNodes } from './mdast-visit.ts';
import { mdxCommentsIn } from './raw-html.ts';

export const GUARD_OPEN = '\uE000';
export const GUARD_CLOSE = '\uE001';
const GUARD_COLON = '\uE002';
const GUARD_AT = '\uE003';
export const GUARD_OPEN_BRACE = '\uE004';
const GUARD_WWW = '\uE00A';
const GUARD_DOUBLE_QUOTE = '\v';
const GUARD_SINGLE_QUOTE = '\f';

const GUARD_LINE_BREAK_TAG = '\uFFFC';

const WORD = String.raw`(?:[^\s\p{P}\p{S}]|&#?\w+;)`;
const LINE_BREAK_TAG_AFTER_RUN_RE = new RegExp(
  String.raw`\uE000(?<=[*_~]\uE000)(?<!${WORD}[*~]+\uE000)(?=br[ \t]*/?\uE001)`,
  'gu',
);
const LINE_BREAK_TAG_BEFORE_RUN_RE = new RegExp(
  String.raw`\uE001(?<=[\uE000\uFFFC]br[ \t]*/?\uE001)(?=[*_~])(?![*~]+${WORD})`,
  'gu',
);
const LINE_BREAK_TAG_STAND_IN_RE = /\uFFFC(?=br(?:[ \t/>\uE001]|$))/g;

const LITERAL_SENTINEL_ESCAPES: ReadonlyArray<readonly [string, string]> = [
  [GUARD_OPEN, '\uE005'],
  [GUARD_CLOSE, '\uE006'],
  [GUARD_COLON, '\uE007'],
  [GUARD_AT, '\uE008'],
  [GUARD_OPEN_BRACE, '\uE009'],
  [GUARD_WWW, '\uE00B'],
  [GUARD_DOUBLE_QUOTE, '\uE00C'],
  [GUARD_SINGLE_QUOTE, '\uE00D'],
];
const HAS_LITERAL_SENTINEL_RE = /[\uE000-\uE004\uE00A\v\f]/;
const HAS_ESCAPED_LITERAL_SENTINEL_RE = /[\uE005-\uE009\uE00B-\uE00D]/;

export const R23_GUARD_SUBSTITUTIONS: ReadonlyArray<{ from: string; to: string }> = [
  { from: '<', to: GUARD_OPEN },
  { from: '>', to: GUARD_CLOSE },
  { from: ':', to: GUARD_COLON },
  { from: '@', to: GUARD_AT },
  { from: '{', to: GUARD_OPEN_BRACE },
  { from: 'w', to: GUARD_WWW },
  { from: '"', to: GUARD_DOUBLE_QUOTE },
  { from: "'", to: GUARD_SINGLE_QUOTE },
];

export const LINE_BREAK_TAG_SUBSTITUTIONS: ReadonlyArray<{ from: string; to: string }> = [
  { from: '<', to: GUARD_LINE_BREAK_TAG },
];

export const R23_SENTINEL_ESCAPE_SUBSTITUTIONS: ReadonlyArray<{ from: string; to: string }> =
  LITERAL_SENTINEL_ESCAPES.map(([from, to]) => ({ from, to }));

const AUTOLINK_RE = /<([a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>]+)>/g;

const LAST_W_OF_WWW_RE = /(?<=ww)w(?=\.)/g;

const HTML_CLOSE_TAG_RE = /<\/([a-z][a-z0-9]*)\s*>/g;

const LOWERCASE_JSX_CANONICAL_TAGS = new Set(['img', 'video', 'audio']);

const LOWERCASE_PAIRED_JSX_TAGS = new Set(['mark', 'u', 'ins']);

const HTML_OPEN_TAG_RE = /<([a-z][a-z0-9]*)(?=[\s/>])/g;

function indexPairedOpeners(
  source: string,
  destinations: AngleDestinationIndex,
  isInCode: (offset: number) => boolean,
  tagCloseAt: (offset: number) => number,
): Map<string, number[]> {
  const openersByTag = new Map<string, number[]>();
  for (const { 1: tag, index: at } of source.matchAll(HTML_OPEN_TAG_RE)) {
    if (!LOWERCASE_PAIRED_JSX_TAGS.has(tag) || destinations.opens.has(at) || isInCode(at)) continue;
    const close = tagCloseAt(at);
    if (close === -1 || source[close - 1] === '/') continue;
    const openers = openersByTag.get(tag);
    if (openers) openers.push(at);
    else openersByTag.set(tag, [at]);
  }
  return openersByTag;
}

const UPPERCASE_CLOSE_TAG_INDEX_RE = /<\/([A-Z][A-Za-z0-9.]*)>/g;

function lowerBound(arr: number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function indexUppercaseCloseTagsByName(
  source: string,
  destinations: AngleDestinationIndex,
): Map<string, number[]> {
  const index = new Map<string, number[]>();
  const re = new RegExp(UPPERCASE_CLOSE_TAG_INDEX_RE.source, 'g');
  let m = re.exec(source);
  while (m !== null) {
    if (destinations.opens.has(m.index)) {
      m = re.exec(source);
      continue;
    }
    const existing = index.get(m[1]);
    if (existing) existing.push(m.index);
    else index.set(m[1], [m.index]);
    m = re.exec(source);
  }
  return index;
}

function indexParagraphBreaks(source: string): number[] {
  const breaks: number[] = [];
  const re = /\n\s*\n/g;
  let m = re.exec(source);
  while (m !== null) {
    breaks.push(m.index);
    m = re.exec(source);
  }
  return breaks;
}

function indexGreaterThan(source: string): number[] {
  const positions: number[] = [];
  let i = source.indexOf('>');
  while (i !== -1) {
    positions.push(i);
    i = source.indexOf('>', i + 1);
  }
  return positions;
}

function indexLiteralDoubleNewlines(source: string): number[] {
  const offsets: number[] = [];
  let i = source.indexOf('\n\n');
  while (i !== -1) {
    offsets.push(i);
    i = source.indexOf('\n\n', i + 1);
  }
  return offsets;
}

const ANGLE_DEST_SCAN_CAP = 1024;

const DEFINITION_LABEL_SIZE_MAX = 999;

const DEFINITION_LINE_START_RE = /(?<![^\n\r]) {0,3}\[/g;

interface AngleDestinationIndex {
  readonly opens: ReadonlySet<number>;
  readonly closes: ReadonlySet<number>;
}

function isGuardSentinel(ch: string | undefined): boolean {
  return (
    ch === GUARD_OPEN ||
    ch === GUARD_CLOSE ||
    ch === GUARD_COLON ||
    ch === GUARD_AT ||
    ch === GUARD_OPEN_BRACE ||
    ch === GUARD_WWW
  );
}

function isSpaceOrTab(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t';
}

function isLineEnding(ch: string | undefined): boolean {
  return ch === '\n' || ch === '\r';
}

function skipSpacesAndTabs(offset: number, source: string): number {
  let j = offset;
  while (isSpaceOrTab(source[j])) j++;
  return j;
}

function lineEndingEnd(offset: number, source: string): number {
  return source[offset] === '\r' && source[offset + 1] === '\n' ? offset + 1 : offset;
}

function inlineLabelStart(labelEnd: number, result: string): number {
  if (isBackslashEscaped(labelEnd, result)) return -1;

  const scanFloor = Math.max(0, labelEnd - ANGLE_DEST_SCAN_CAP);
  for (let j = labelEnd - 1; j >= scanFloor; j--) {
    const ch = result[j];
    if (isLineEnding(ch) || ch === '`') return -1;
    if (ch !== '[' && ch !== ']') continue;
    if (isBackslashEscaped(j, result)) continue;
    if (ch === ']') return -1;
    if (result[j + 1] === '^') return -1;
    if (result[j - 1] === ']') return -1;
    return j;
  }
  return -1;
}

function isBackslashEscaped(offset: number, source: string): boolean {
  let count = 0;
  for (let j = offset - 1; j >= 0 && source[j] === '\\'; j--) count++;
  return count % 2 === 1;
}

function hasUnescapedPipe(from: number, to: number, source: string): boolean {
  for (let j = from; j < to; j++) {
    if (source[j] === '|' && !isBackslashEscaped(j, source)) return true;
  }
  return false;
}

function isTableDelimiterRowAfter(offset: number, source: string): boolean {
  let lineStart = offset;
  while (lineStart < source.length && !isLineEnding(source[lineStart])) lineStart++;
  if (lineStart >= source.length) return false;
  lineStart = lineEndingEnd(lineStart, source) + 1;
  let lineEnd = lineStart;
  while (lineEnd < source.length && !isLineEnding(source[lineEnd])) lineEnd++;
  return isTableDelimiterRow(source.slice(lineStart, lineEnd));
}

function isSerializableAfterEscapedBackslash(ch: string | undefined): boolean {
  return ch === BACKSLASH_ESCAPE_PUA_MARK || angleDestinationEscapesBackslashBefore(ch);
}

function enclosedDestinationClose(offset: number, result: string): number {
  const scanCeil = Math.min(result.length, offset + 1 + ANGLE_DEST_SCAN_CAP);
  for (let j = offset + 1; j < scanCeil; j++) {
    const ch = result[j];
    if (ch === '>') return j;
    if (ch === BACKSLASH_ESCAPE_PUA_MARK && result[j + 1] === '<') {
      j++;
      continue;
    }
    if (ch === '<' || isLineEnding(ch) || isGuardSentinel(ch)) return -1;
    if (ch === '\\') {
      const next = result[j + 1];
      if (next === '\\' && !isSerializableAfterEscapedBackslash(result[j + 2])) return -1;
      if (angleDestinationReproducesEscapeOf(next)) j++;
      else if (isAsciiPunctuation(next)) return -1;
    }
  }
  return -1;
}

function titleEnd(offset: number, result: string): number {
  const opener = result[offset];
  const marker = opener === '(' ? ')' : opener === '"' || opener === "'" ? opener : null;
  if (marker === null) return -1;
  const scanCeil = Math.min(result.length, offset + 1 + ANGLE_DEST_SCAN_CAP);
  for (let j = offset + 1; j < scanCeil; j++) {
    const ch = result[j];
    if (ch === marker) return j + 1;
    if (isLineEnding(ch) || (marker === ')' && ch === '(')) return -1;
    if (ch === '\\') {
      const next = result[j + 1];
      if (next === marker || next === '\\' || (marker === ')' && next === '(')) j++;
    }
  }
  return -1;
}

function resourceEnd(offset: number, result: string): number {
  if (result[offset] === ')') return offset;
  const titleStart = skipSpacesAndTabs(offset, result);
  if (titleStart === offset) return -1;
  const afterTitle = titleEnd(titleStart, result);
  return afterTitle !== -1 && result[afterTitle] === ')' ? afterTitle : -1;
}

function resourceAngleDestinationClose(offset: number, result: string): number {
  const labelStart = inlineLabelStart(offset - 2, result);
  if (labelStart === -1) return -1;
  const destClose = enclosedDestinationClose(offset, result);
  if (destClose === -1) return -1;
  const end = resourceEnd(destClose + 1, result);
  if (end === -1 || hasUnescapedPipe(labelStart, end, result)) return -1;
  return destClose;
}

function canStartDefinitionAfter(lineStart: number, labelEnd: number, source: string): boolean {
  let end = lineStart - 1;
  if (source[end] === '\n' && source[end - 1] === '\r') end--;
  let start = end;
  while (start > 0 && !isLineEnding(source[start - 1])) start--;
  const above = restoreFromMdxString(source.slice(start, end).replace(/[ \t]+$/, ''));
  if (above === '' || above === '</details>') return true;
  return (
    above.startsWith('<!--') &&
    above.indexOf('-->') === above.length - 3 &&
    source.indexOf(']', lineStart) === labelEnd
  );
}

function definitionLabelEnd(bracket: number, source: string): number {
  if (source[bracket + 1] === '^') return -1;
  let seenContent = false;
  const scanCeil = Math.min(source.length, bracket + 2 + DEFINITION_LABEL_SIZE_MAX);
  for (let j = bracket + 1; j < scanCeil; j++) {
    const ch = source[j];
    if (ch === ']') return seenContent ? j : -1;
    if (ch === '[' || isLineEnding(ch)) return -1;
    if (ch === '\\') {
      const next = source[j + 1];
      if (next === '[' || next === ']' || next === '\\') j++;
      seenContent = true;
      continue;
    }
    if (!isSpaceOrTab(ch)) seenContent = true;
  }
  return -1;
}

function definitionTitleLineEnd(lineEnd: number, source: string): number {
  const titleStart = skipSpacesAndTabs(lineEnd + 1, source);
  const afterTitle = titleEnd(titleStart, source);
  if (afterTitle === -1) return lineEnd;
  const j = skipSpacesAndTabs(afterTitle, source);
  if (j >= source.length) return source.length;
  return isLineEnding(source[j]) ? lineEndingEnd(j, source) : lineEnd;
}

function definitionEnd(offset: number, source: string): number {
  let j = skipSpacesAndTabs(offset, source);
  if (j >= source.length) return source.length;
  if (isLineEnding(source[j])) return definitionTitleLineEnd(lineEndingEnd(j, source), source);
  if (j === offset) return -1;
  const afterTitle = titleEnd(j, source);
  if (afterTitle === -1) return -1;
  j = skipSpacesAndTabs(afterTitle, source);
  if (j >= source.length) return source.length;
  return isLineEnding(source[j]) ? lineEndingEnd(j, source) : -1;
}

function indexDefinitionAngleDestinations(
  source: string,
  opens: Set<number>,
  closes: Set<number>,
): void {
  let lastDefinitionEnd = -1;
  for (const m of source.matchAll(DEFINITION_LINE_START_RE)) {
    const lineStart = m.index;
    const labelEnd = definitionLabelEnd(lineStart + m[0].length - 1, source);
    if (labelEnd === -1 || source[labelEnd + 1] !== ':') continue;
    if (
      lineStart !== 0 &&
      lineStart !== lastDefinitionEnd + 1 &&
      !canStartDefinitionAfter(lineStart, labelEnd, source)
    ) {
      continue;
    }
    const lt = skipSpacesAndTabs(labelEnd + 2, source);
    if (source[lt] !== '<') continue;
    const gt = enclosedDestinationClose(lt, source);
    if (gt === -1) continue;
    const end = definitionEnd(gt + 1, source);
    if (end === -1 || isTableDelimiterRowAfter(gt, source)) continue;
    opens.add(lt);
    closes.add(gt);
    lastDefinitionEnd = end;
  }
}

function indexAngleDestinations(source: string): AngleDestinationIndex {
  const opens = new Set<number>();
  const closes = new Set<number>();
  let at = source.indexOf('](<');
  while (at !== -1) {
    const close = resourceAngleDestinationClose(at + 2, source);
    if (close !== -1) {
      opens.add(at + 2);
      closes.add(close);
    }
    at = source.indexOf('](<', at + 3);
  }
  indexDefinitionAngleDestinations(source, opens, closes);
  return { opens, closes };
}

function openersWithCloser(
  source: string,
  tag: string,
  openers: readonly number[],
  destinations: AngleDestinationIndex,
): ReadonlySet<number> {
  const closed = new Set<number>();
  const open: number[] = [];
  let next = 0;
  for (const { index: at } of source.matchAll(new RegExp(`</${tag}\\s*>`, 'g'))) {
    if (destinations.opens.has(at)) continue;
    for (; openers[next] < at; next += 1) open.push(openers[next]);
    const opener = open.pop();
    if (opener !== undefined) closed.add(opener);
  }
  return closed;
}

const GUARDED_COMPONENT_RE = new RegExp(`${GUARD_OPEN}[A-Z]`);

const COMPONENT_TAG_OR_BLANK_LINE_RE = new RegExp(
  `(${GUARD_OPEN}|</?)([A-Z][A-Za-z0-9.]*)|\\n\\s*\\n`,
  'g',
);

function guardClosersOfGuardedComponents(
  source: string,
  destinations: AngleDestinationIndex,
  isInCode: (offset: number) => boolean,
): string {
  if (!GUARDED_COMPONENT_RE.test(source)) return source;
  const tagEnds = new Map(indexUppercaseTagSpans(source, indexGreaterThan(source)));
  const openersByTag = new Map<string, number>();
  const guardedInParagraph = new Set<string>();
  return source.replace(
    COMPONENT_TAG_OR_BLANK_LINE_RE,
    (match, open: string | undefined, tag: string, at: number) => {
      if (open === undefined) guardedInParagraph.clear();
      if (open === undefined || isInCode(at) || destinations.opens.has(at)) return match;
      if (open === GUARD_OPEN) guardedInParagraph.add(tag);
      const end = tagEnds.get(at);
      if (end === undefined) return match;
      const openers = openersByTag.get(tag) ?? 0;
      if (open === '<') {
        if (source[end - 1] !== '/') openersByTag.set(tag, openers + 1);
      } else if (openers > 0) openersByTag.set(tag, openers - 1);
      else if (guardedInParagraph.has(tag)) return `${GUARD_OPEN}${match.slice(1)}`;
      return match;
    },
  );
}

const LOWERCASE_TAG_RE =
  /<([a-z][a-z0-9]*)(\/|\s(?:=\s*"[^"]*"|=\s*'[^']*'|"[^"<>]*(?<!=)"|[^<>"])*)?(>)?/g;

const TEXT_AFTER_SPACE_RE = /[ \t]+\S/y;

function endsAtQuoteMark(paragraph: string, at: number, inside: string, end: number): boolean {
  if (!/\n[ \t]*$/.test(inside)) return false;
  const lineStart = paragraph.lastIndexOf('\n', at) + 1;
  if (paragraph[skipSpacesAndTabs(lineStart, paragraph)] === '>') return true;
  TEXT_AFTER_SPACE_RE.lastIndex = end;
  return !inside.includes('=') && TEXT_AFTER_SPACE_RE.test(paragraph);
}

function replaceLowercaseHtmlTags(
  source: string,
  replace: (match: string, tag: string, offset: number) => string,
): string {
  let nextStart = 0;
  const replaceInParagraph = (paragraph: string): string => {
    const start = nextStart;
    nextStart += paragraph.length;
    return paragraph.replace(
      LOWERCASE_TAG_RE,
      (match, tag: string, inside: string | undefined, close: string | undefined, at: number) =>
        close === undefined || endsAtQuoteMark(paragraph, at, inside ?? '', at + match.length)
          ? match
          : replace(match, tag, start + at),
    );
  };
  return source
    .split(/(\n\s*\n)/)
    .map(replaceInParagraph)
    .join('');
}

function guardHtmlComments(source: string): string {
  if (!source.includes('<!--')) return source;
  const code = findCode(source);
  const isInCode = (at: number) => code.some((regions) => isInsideFence(at, regions));
  let result = '';
  let copied = 0;
  for (const { start, end } of closedHtmlComments(source, isInCode)) {
    result +=
      source.slice(copied, start) +
      source.slice(start, end).replaceAll('<', GUARD_OPEN).replaceAll('>', GUARD_CLOSE);
    copied = end;
  }
  return result + source.slice(copied);
}

function guardAngleBrackets(
  match: string,
  offset: number,
  destinations: AngleDestinationIndex,
): string {
  let out = '';
  for (let i = 0; i < match.length; i++) {
    const ch = match[i];
    if (ch === '<') out += destinations.opens.has(offset + i) ? ch : GUARD_OPEN;
    else if (ch === '>') out += destinations.closes.has(offset + i) ? ch : GUARD_CLOSE;
    else out += ch;
  }
  return out;
}

const QUOTED_ADDRESS_RE = /=\s*(["'])https?:\/\/(?:(?!\1)[^\s<>])*(?<![*_~])\1/gi;

export function addressStartsInTags(text: string): ReadonlySet<number> {
  const starts = new Set<number>();
  replaceLowercaseHtmlTags(text, (match, _tag, offset) => {
    for (const { 0: address, 1: quote, index } of match.matchAll(QUOTED_ADDRESS_RE)) {
      starts.add(offset + index + address.indexOf(quote) + 1);
    }
    return match;
  });
  return starts;
}

function tagCloseInParagraph(
  offset: number,
  greaterThanOffsets: number[],
  paragraphBreaks: number[],
): number {
  const tagClose = greaterThanOffsets[lowerBound(greaterThanOffsets, offset)] ?? -1;
  const nextBlankLine = paragraphBreaks[lowerBound(paragraphBreaks, offset)] ?? Infinity;
  return tagClose < nextBlankLine ? tagClose : -1;
}

function indexUppercaseTagEnds(
  source: string,
  quotes: 'all' | 'double',
  reservedClosers: ReadonlySet<number>,
): Int32Array {
  const ends = new Int32Array(source.length + 1);
  const braceCloses = new Int32Array(source.length + 1);
  ends[source.length] = -1;
  braceCloses[source.length] = -1;
  const quoteCharacters = quotes === 'all' ? ['"', "'", '`'] : ['"'];
  const quoteEnds = quoteCharacters.map(() => -1);
  const quoteEndsAfterNext = quoteCharacters.map(() => -1);
  for (let i = source.length - 1; i >= 0; i--) {
    const ch = source[i];
    const quote = quoteCharacters.indexOf(ch);
    let next = i + 1;
    if (quote !== -1 || ch === '{') {
      const close = quote !== -1 ? quoteEnds[quote] : braceCloses[i + 1];
      next = close === -1 ? source.length : close + 1;
    }
    ends[i] = ch === '>' && !reservedClosers.has(i) ? i : ends[next];
    braceCloses[i] = ch === '}' ? i : braceCloses[next];
    for (let q = 0; q < quoteCharacters.length; q++) {
      const end =
        ch === quoteCharacters[q] ? i : ch === '\\' ? quoteEndsAfterNext[q] : quoteEnds[q];
      quoteEndsAfterNext[q] = quoteEnds[q];
      quoteEnds[q] = end;
    }
  }
  return ends;
}

function indexUppercaseTagSpans(
  source: string,
  greaterThanOffsets: number[],
): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const doubleNewlineOffsets = indexLiteralDoubleNewlines(source);
  let tagEnds: Int32Array | undefined;
  const TAG_START_RE = /<\/?([A-Z][A-Za-z0-9.]*)/g;
  for (const m of source.matchAll(TAG_START_RE)) {
    const tagStart = m.index;
    if (spans.length > 0) {
      const [prevStart, prevEnd] = spans[spans.length - 1];
      if (tagStart > prevStart && tagStart <= prevEnd) continue;
    }
    const scanStart = tagStart + m[0].length;
    const dnIdx = lowerBound(doubleNewlineOffsets, tagStart);
    const scanEnd =
      dnIdx < doubleNewlineOffsets.length ? doubleNewlineOffsets[dnIdx] : source.length;
    const gtIdx = lowerBound(greaterThanOffsets, scanStart);
    if (gtIdx >= greaterThanOffsets.length || greaterThanOffsets[gtIdx] >= scanEnd) continue;
    tagEnds ??= indexUppercaseTagEnds(source, 'all', new Set());
    const terminator = tagEnds[scanStart];
    if (terminator !== -1 && terminator < scanEnd) spans.push([tagStart, terminator]);
  }
  return spans;
}

function isOffsetInsideAnyRegion(offset: number, regions: Array<[number, number]>): boolean {
  if (regions.length === 0) return false;
  let lo = 0;
  let hi = regions.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const [start, end] = regions[mid];
    if (offset <= start) hi = mid - 1;
    else if (offset > end) lo = mid + 1;
    else return true;
  }
  return false;
}

function isUppercaseJsxSelfClosingAt(
  scanStart: number,
  result: string,
  nextBlankLine: number,
  tagEnds: Int32Array,
): boolean {
  const scanEnd = Math.min(result.length, nextBlankLine);
  const close = tagEnds[scanStart];
  return close > 0 && close < scanEnd && result[close - 1] === '/';
}

export interface BraceSpan {
  readonly start: number;
  readonly end: number;
}

export function scanBraceSpans(
  source: string,
  options: { readonly escapeAware: boolean },
): { readonly matched: readonly BraceSpan[]; readonly unmatched: readonly number[] } {
  if (!source.includes('{')) return { matched: [], unmatched: [] };
  const unmatched = [
    ...unmatchedBraceOpeners(source, options.escapeAware),
    ...(options.escapeAware ? bracesThatNeverClose(source) : []),
  ];
  const skip = new Set<number>(unmatched);
  const matched: BraceSpan[] = [];
  const stack: number[] = [];
  const isLetterHere = (at: number) =>
    skip.has(at) || (options.escapeAware && stack.length === 0 && isBackslashEscaped(at, source));
  forEachBrace(source, false, {
    onFlush: () => {
      stack.length = 0;
    },
    onBrace: (i, char) => {
      if (isLetterHere(i)) return;
      if (char === '{') {
        stack.push(i);
      } else if (stack.length > 0) {
        const open = stack.pop() as number;
        if (stack.length === 0) matched.push({ start: open, end: i + 1 });
      }
    },
  });
  return { matched, unmatched };
}

export function bracesThatNeverClose(source: string): number[] {
  const letters = new Set(unmatchedBraceOpeners(source, true));
  const open: number[] = [];
  forEachBrace(source, false, {
    onFlush: () => {},
    onBrace: (i, char) => {
      if (letters.has(i)) return;
      if (char === '{') open.push(i);
      else open.pop();
    },
  });
  const { comments } = mdxCommentsIn(source);
  return open.filter((at) => !isBackslashEscaped(at, source) && !isInsideFence(at, comments));
}

function unmatchedBraceOpeners(source: string, escapeAware: boolean): number[] {
  const unmatched: number[] = [];
  const stack: number[] = [];
  const flush = () => {
    for (const index of stack) unmatched.push(index);
    stack.length = 0;
  };
  forEachBrace(source, escapeAware, {
    onFlush: flush,
    onBrace: (i, char) => {
      if (char === '{') stack.push(i);
      else if (stack.length > 0) stack.pop();
    },
  });
  flush();
  return unmatched;
}

function forEachBrace(
  source: string,
  escapeAware: boolean,
  visitor: { onFlush: () => void; onBrace: (index: number, char: '{' | '}') => void },
): void {
  for (let i = 0; i < source.length; i++) {
    if (source[i] === '\n') {
      const next = source[i + 1];
      if (next === '\n' || next === '>') {
        visitor.onFlush();
        if (next === '\n') {
          while (source[i + 1] === '\n') i++;
        }
        continue;
      }
    }
    const char = source[i];
    if (char !== '{' && char !== '}') continue;
    if (escapeAware && isBackslashEscaped(i, source)) continue;
    visitor.onBrace(i, char);
  }
}

export function protectFromMdx(source: string): string {
  let result = source;

  if (HAS_LITERAL_SENTINEL_RE.test(result)) {
    for (const [sentinel, escapeChar] of LITERAL_SENTINEL_ESCAPES) {
      result = result.replaceAll(sentinel, escapeChar);
    }
  }

  result = guardHtmlComments(result);

  const angleDestinations = indexAngleDestinations(result);

  result = result.replace(AUTOLINK_RE, (match, uri: string, offset: number) => {
    if (angleDestinations.closes.has(offset + match.length - 1)) return match;
    const safe = uri
      .replaceAll(':', GUARD_COLON)
      .replaceAll('@', GUARD_AT)
      .replace(LAST_W_OF_WWW_RE, GUARD_WWW);
    return `${GUARD_OPEN}${safe}${GUARD_CLOSE}`;
  });

  result = result.replaceAll(
    `${BACKSLASH_ESCAPE_PUA_MARK}<`,
    `${BACKSLASH_ESCAPE_PUA_MARK}${GUARD_OPEN}`,
  );

  const exemptedClosers = new Map<string, number>();
  const fencedRegions = findFencedRegions(result);
  const inlineCodeRegions = findInlineCodeRegions(result);
  const isInCode = (offset: number) =>
    isInsideFence(offset, fencedRegions) || isInsideFence(offset, inlineCodeRegions);
  result = guardClosersOfGuardedComponents(result, angleDestinations, isInCode);
  const paragraphBreaks = indexParagraphBreaks(result);
  let greaterThanOffsets = indexGreaterThan(result);
  const tagCloseAt = (offset: number) =>
    tagCloseInParagraph(offset, greaterThanOffsets, paragraphBreaks);
  const pairedOpeners = indexPairedOpeners(result, angleDestinations, isInCode, tagCloseAt);
  result = result.replace(HTML_CLOSE_TAG_RE, (match, tag: string, offset: number) => {
    if (angleDestinations.opens.has(offset)) return match;
    if (LOWERCASE_PAIRED_JSX_TAGS.has(tag) && !isInCode(offset)) {
      const used = exemptedClosers.get(tag) ?? 0;
      if (used < lowerBound(pairedOpeners.get(tag) ?? [], offset)) {
        exemptedClosers.set(tag, used + 1);
        return match;
      }
    }
    return match.replace(/</g, GUARD_OPEN).replace(/>/g, GUARD_CLOSE);
  });

  const lateGuards = new Map<number, string>();
  result = replaceLowercaseHtmlTags(result, (match, tag, offset) => {
    if (angleDestinations.opens.has(offset)) return match;
    if (LOWERCASE_JSX_CANONICAL_TAGS.has(tag) && match.endsWith('/>')) {
      return match;
    }
    if (LOWERCASE_PAIRED_JSX_TAGS.has(tag)) {
      return match;
    }
    if (tag[0] === tag[0].toLowerCase() && tag[0] !== tag[0].toUpperCase()) {
      for (const { 0: address, 1: quote, index } of match.matchAll(QUOTED_ADDRESS_RE)) {
        const guard = quote === '"' ? GUARD_DOUBLE_QUOTE : GUARD_SINGLE_QUOTE;
        lateGuards.set(offset + index + address.length - 1, guard);
      }
      return guardAngleBrackets(match, offset, angleDestinations);
    }
    return match;
  });

  result = result.replace(/<>/g, (match, offset: number) =>
    angleDestinations.opens.has(offset)
      ? match
      : guardAngleBrackets(match, offset, angleDestinations),
  );

  const closeTagOffsets = indexUppercaseCloseTagsByName(result, angleDestinations);
  greaterThanOffsets = indexGreaterThan(result);
  const uppercaseTagSpans = indexUppercaseTagSpans(result, greaterThanOffsets);
  let uppercaseSelfClosingTagEnds: Int32Array | undefined;
  const closedOpeners = new Map<string, ReadonlySet<number>>();

  result = result.replace(/</g, (match, offset) => {
    if (angleDestinations.opens.has(offset)) return match;

    if (isOffsetInsideAnyRegion(offset, uppercaseTagSpans)) return match;

    const lookahead = result.slice(offset, offset + 256);

    if (lookahead[1] === '/') {
      if (/^<\/[a-zA-Z][a-zA-Z0-9.]*[ \t]*>/.test(lookahead)) return match;
      return GUARD_OPEN;
    }

    const lowercaseNameMatch = /^<([a-z][a-z0-9]*)/.exec(lookahead);
    if (
      lowercaseNameMatch &&
      LOWERCASE_JSX_CANONICAL_TAGS.has(lowercaseNameMatch[1]) &&
      result[tagCloseAt(offset) - 1] === '/'
    ) {
      return match;
    }

    const lowercasePairedMatch = /^<([a-z][a-z0-9]*)([\s/>])/.exec(lookahead);
    if (lowercasePairedMatch && LOWERCASE_PAIRED_JSX_TAGS.has(lowercasePairedMatch[1])) {
      const pairedTagName = lowercasePairedMatch[1];
      if (lookahead.startsWith(`<${pairedTagName}/>`)) {
        return match;
      }
      const openers = pairedOpeners.get(pairedTagName) ?? [];
      const closed =
        closedOpeners.get(pairedTagName) ??
        openersWithCloser(result, pairedTagName, openers, angleDestinations);
      closedOpeners.set(pairedTagName, closed);
      return closed.has(offset) ? match : GUARD_OPEN;
    }

    const tagMatch = /^<([A-Z][a-zA-Z0-9.]*)[\s/>]/.exec(lookahead);
    if (!tagMatch) {
      return GUARD_OPEN;
    }

    const tagName = tagMatch[1];

    const pbIdx = lowerBound(paragraphBreaks, offset);
    const nextBlankLine = pbIdx < paragraphBreaks.length ? paragraphBreaks[pbIdx] : result.length;

    const scanStart = offset + 1 + tagName.length;
    if (greaterThanOffsets.length > 0) {
      uppercaseSelfClosingTagEnds ??= indexUppercaseTagEnds(
        result,
        'double',
        angleDestinations.closes,
      );
      if (
        isUppercaseJsxSelfClosingAt(scanStart, result, nextBlankLine, uppercaseSelfClosingTagEnds)
      ) {
        return match;
      }
    }

    const positions = closeTagOffsets.get(tagName);
    if (positions) {
      const idx = lowerBound(positions, offset);
      if (idx < positions.length) {
        return match;
      }
    }

    return GUARD_OPEN;
  });

  {
    const { unmatched } = scanBraceSpans(result, { escapeAware: true });
    for (const pos of unmatched) lateGuards.set(pos, GUARD_OPEN_BRACE);

    if (lateGuards.size > 0) {
      const chars = result.split('');
      for (const [pos, guard] of lateGuards) {
        chars[pos] = guard;
      }
      result = chars.join('');
    }
  }

  return result
    .replace(LINE_BREAK_TAG_AFTER_RUN_RE, GUARD_LINE_BREAK_TAG)
    .replace(LINE_BREAK_TAG_BEFORE_RUN_RE, '>');
}

export function readableTagsOf(markdown: string): (at: number) => boolean {
  const source = encodeBackslashEscapes(markdown);
  const guarded = protectFromMdx(source);
  const linkAddresses = indexAngleDestinations(source).opens;
  const inlineCode = findInlineCodeRegions(source);
  const braces = scanBraceSpans(source, { escapeAware: true }).matched.map(
    ({ start, end }): [number, number] => [start, end - 1],
  );
  return (at) =>
    guarded[at] === '<' &&
    !linkAddresses.has(at) &&
    !isInsideFence(at, inlineCode) &&
    !isOffsetInsideAnyRegion(at, braces);
}

export function escapeReadableTags(markdown: string): string {
  if (!markdown.includes('<')) return markdown;
  const isReadAsTag = readableTagsOf(markdown);
  return markdown.replace(/</g, (open, at: number) => (isReadAsTag(at) ? `\\${open}` : open));
}

function hasSentinels(s: string): boolean {
  return (
    HAS_LITERAL_SENTINEL_RE.test(s) ||
    HAS_ESCAPED_LITERAL_SENTINEL_RE.test(s) ||
    s.includes(GUARD_LINE_BREAK_TAG)
  );
}

export function restoreFromMdx() {
  return (tree: Root) => {
    visitMdastNodes(tree, (node: Nodes) => {
      const rec = node as unknown as Record<string, unknown>;
      if (typeof rec.value === 'string' && hasSentinels(rec.value)) {
        rec.value = restoreFromMdxString(rec.value);
      }
      if (typeof rec.url === 'string' && hasSentinels(rec.url)) {
        if (rec.url.startsWith(GUARD_OPEN)) recordGuardedDestinationOpen(node);
        rec.url = restoreFromMdxString(rec.url);
      }
      if (typeof rec.title === 'string' && hasSentinels(rec.title)) {
        rec.title = restoreFromMdxString(rec.title);
      }
      if (typeof rec.alt === 'string' && hasSentinels(rec.alt)) {
        rec.alt = restoreFromMdxString(rec.alt);
      }
      if (typeof rec.lang === 'string' && hasSentinels(rec.lang)) {
        rec.lang = restoreFromMdxString(rec.lang);
      }
      if (typeof rec.meta === 'string' && hasSentinels(rec.meta)) {
        rec.meta = restoreFromMdxString(rec.meta);
      }
    });
  };
}

function recordGuardedDestinationOpen(node: Nodes): void {
  if (node.type !== 'link' && node.type !== 'image' && node.type !== 'definition') return;
  node.data ??= {};
  node.data.sourceGuardedDestinationOpen = true;
}

export function restoreFromMdxString(s: string): string {
  let out = s
    .replace(LINE_BREAK_TAG_STAND_IN_RE, '<')
    .replaceAll(GUARD_OPEN, '<')
    .replaceAll(GUARD_CLOSE, '>')
    .replaceAll(GUARD_COLON, ':')
    .replaceAll(GUARD_AT, '@')
    .replaceAll(GUARD_OPEN_BRACE, '{')
    .replaceAll(GUARD_WWW, 'w')
    .replaceAll(GUARD_DOUBLE_QUOTE, '"')
    .replaceAll(GUARD_SINGLE_QUOTE, "'");
  if (HAS_ESCAPED_LITERAL_SENTINEL_RE.test(out)) {
    for (const [sentinel, escapeChar] of LITERAL_SENTINEL_ESCAPES) {
      out = out.replaceAll(escapeChar, sentinel);
    }
  }
  return out;
}
