import { unescapeLinkDestination } from './angle-destination-escapes.ts';
import {
  goesOnAsMarkdownLink,
  isWikiHeading,
  normalizeWikiSeparatorEscapes,
} from './wiki-escape.ts';

const WIKI_BODY_SOURCE = String.raw`\[\[([^\n#[\]|]*)(?:#([^\n[\]|]+))?(?:\|([^\n[\]]+))?\]\]`;

const ANGLE_DESTINATION_RE = /<(?:[^<>\\\r\n]|\\[^\r\n])*>/y;
const PARSER_DESTINATION_NESTING_LIMIT = 32;

const LABEL_CHAR_SOURCE = String.raw`(?:[^\\[\]\n]|\\.)`;
const STRICT_LABEL_RE = new RegExp(String.raw`(!?)\[(${LABEL_CHAR_SOURCE}*)\]\(`, 'y');
const BADGE_INNER_RE = new RegExp(String.raw`\[!\[(${LABEL_CHAR_SOURCE}*)\]\(`, 'y');

const wikiPattern = (flags: string) => new RegExp(`(!?)${WIKI_BODY_SOURCE}`, flags);
const WIKI_AT_RE = wikiPattern('y');
const WIKI_SCAN_RE = wikiPattern('g');

export interface WikiLinkMatch {
  embed: boolean;
  target: string;
  targetRaw: string;
  anchor: string | null;
  anchorRaw: string | null;
  alias: string | null;
  aliasRaw: string | null;
  start: number;
  end: number;
}

export interface MarkdownLinkMatch {
  image: boolean;
  label: string;
  hrefRaw: string;
  href: string;
  titleSuffix: string;
  start: number;
  end: number;
}

function toWikiLinkMatch(match: RegExpExecArray, start: number): WikiLinkMatch | null {
  const targetRaw = match[2] ?? '';
  const anchorRaw = match[3] ?? null;
  const aliasRaw = match[4] ?? null;
  const { target, anchor, alias } = normalizeWikiSeparatorEscapes(
    {
      target: targetRaw.trim(),
      anchor: anchorRaw?.trim() || null,
      alias: aliasRaw?.trim() || null,
    },
    { separatorCrossed: aliasRaw !== null },
  );
  const isLinkLabel = goesOnAsMarkdownLink(match.input.slice(match.index + match[0].length));
  if (!target && (targetRaw !== '' || match[1] || isLinkLabel || !isWikiHeading({ anchor, alias })))
    return null;
  return {
    embed: match[1] === '!',
    target,
    targetRaw,
    anchor,
    anchorRaw,
    alias,
    aliasRaw,
    start,
    end: start + match[0].length,
  };
}

export function unwrapAngleHref(rawHref: string): string {
  return rawHref.startsWith('<') && rawHref.endsWith('>') ? rawHref.slice(1, -1) : rawHref;
}

function bareDestinationEnd(line: string, start: number): number | null {
  let depth = 0;
  for (let i = start; i < line.length; i++) {
    const char = line.charAt(i);
    if (char === '\\') {
      const next = line[i + 1];
      if (next === '(' || next === ')' || next === '\\') i++;
    } else if (char === '(') {
      if (depth === PARSER_DESTINATION_NESTING_LIMIT) return null;
      depth++;
    } else if (char === ')' && depth > 0) {
      depth--;
    } else if (char === ')' || /\s/.test(char)) {
      return depth === 0 && i > start ? i : null;
    }
  }
  return null;
}

interface TitleMemo {
  readonly ends: Map<number, number>;
  parenEnds?: Int32Array;
  legacyParenStops?: Int32Array;
}

interface LineMemo {
  readonly titles: TitleMemo;
  readonly balancedMisses?: Set<number>;
}

function titleGapEnd(line: string, start: number, horizontal: RegExp): number {
  let i = start;
  while (i < line.length && horizontal.test(line[i])) i++;
  if (line[i] !== '\n' && line[i] !== '\r') return i;
  i += line.startsWith('\r\n', i) ? 2 : 1;
  while (i < line.length && horizontal.test(line[i])) i++;
  return i;
}

function nextTitleCharacter(line: string, i: number, close: string): number {
  if (line[i] === '\\' && (line[i + 1] === close || line[i + 1] === '\\')) return i + 2;
  return i + 1;
}

function findTitleStop(line: string, start: number, close: string, knownEnds?: Int32Array): number {
  let i = start;
  while (i < line.length && !knownEnds?.[i] && line[i] !== close) {
    if (line[i] === '\n' || line[i] === '\r') {
      const next = titleGapEnd(line, i, /[ \t]/);
      if (line[next] === '\n' || line[next] === '\r') break;
      i = next;
    } else {
      i = nextTitleCharacter(line, i, close);
    }
  }
  return i;
}

function endAfterTitle(line: string, stop: number, close: string): number {
  if (line[stop] !== close) return -1;
  const outer = titleGapEnd(line, stop + 1, /[ \t]/);
  return line[outer] === ')' ? outer + 1 : -1;
}

function findParenTitleStop(line: string, start: number, titles: TitleMemo): number {
  titles.parenEnds ??= new Int32Array(line.length + 1);
  const ends = titles.parenEnds;
  const stop = findTitleStop(line, start, ')', ends);
  const end = ends[stop] || endAfterTitle(line, stop, ')');
  for (let i = start; i <= stop; i = nextTitleCharacter(line, i, ')')) ends[i] = end;
  return end;
}

function scanLegacyWideLeadTitle(
  line: string,
  hrefEnd: number,
  opening: number,
  marker: '(' | '"' | "'",
  titles: TitleMemo,
): number {
  if (/\r(?!\n)/.test(line.slice(hrefEnd, opening))) return -1;
  const start = opening + 1;
  const close = marker === '(' ? ')' : marker;
  if (marker === '(') {
    titles.legacyParenStops ??= new Int32Array(line.length + 1);
    const knownStopsPlusOne = titles.legacyParenStops;
    let scanned = start;
    while (
      scanned < line.length &&
      !knownStopsPlusOne[scanned] &&
      line[scanned] !== ')' &&
      line[scanned] !== '\n'
    ) {
      scanned++;
    }
    const known = knownStopsPlusOne[scanned];
    const stop = known ? known - 1 : scanned;
    knownStopsPlusOne.fill(stop + 1, start, scanned);
    return line[stop] === ')' && line[stop + 1] === ')' ? stop + 2 : -1;
  }
  let stop = start;
  while (stop < line.length && line[stop] !== close && line[stop] !== '\n') stop++;
  return line[stop] === close && line[stop + 1] === ')' ? stop + 2 : -1;
}

function scanTitle(line: string, hrefEnd: number, titles: TitleMemo): number {
  const opening = titleGapEnd(line, hrefEnd, /[^\S\r\n]/);
  const marker = line[opening];
  const wideLead = /[^ \t\r\n]/.test(line.slice(hrefEnd, opening));
  if (marker === ')') return wideLead ? -1 : opening + 1;
  if (opening === hrefEnd || (marker !== '(' && marker !== '"' && marker !== "'")) return -1;
  if (wideLead) return scanLegacyWideLeadTitle(line, hrefEnd, opening, marker, titles);
  const close = marker === '(' ? ')' : marker;
  return marker === '('
    ? findParenTitleStop(line, opening + 1, titles)
    : endAfterTitle(line, findTitleStop(line, opening + 1, close), close);
}

function titleAndCloseEnd(line: string, hrefEnd: number, memo: LineMemo): number | null {
  if (line[hrefEnd] === ')') return hrefEnd + 1;
  const { titles } = memo;
  const end = titles.ends.get(hrefEnd) ?? scanTitle(line, hrefEnd, titles);
  titles.ends.set(hrefEnd, end);
  return end < 0 ? null : end;
}

function readWithLabel(
  line: string,
  start: number,
  labelPattern: RegExp,
  memo: LineMemo,
): MarkdownLinkMatch | null {
  labelPattern.lastIndex = start;
  const label = labelPattern.exec(line);
  if (!label) return null;
  return readDestination(line, start, labelPattern.lastIndex, memo);
}

export function markdownDestinationScanner(
  line: string,
): (start: number, hrefStart: number) => MarkdownLinkMatch | null {
  const memo: LineMemo = { titles: { ends: new Map() } };
  return (start, hrefStart) => readDestination(line, start, hrefStart, memo);
}

function readDestination(
  line: string,
  start: number,
  hrefStart: number,
  memo: LineMemo,
): MarkdownLinkMatch | null {
  ANGLE_DESTINATION_RE.lastIndex = hrefStart;
  let hrefEnd = ANGLE_DESTINATION_RE.test(line) ? ANGLE_DESTINATION_RE.lastIndex : null;
  let end = hrefEnd === null ? null : titleAndCloseEnd(line, hrefEnd, memo);
  if (hrefEnd === null || end === null) {
    if (line[hrefStart] === '<') return null;
    hrefEnd = bareDestinationEnd(line, hrefStart);
    if (hrefEnd === null) return null;
    end = titleAndCloseEnd(line, hrefEnd, memo);
    if (end === null) return null;
  }
  const hrefRaw = line.slice(hrefStart, hrefEnd);
  return {
    image: line[start] === '!',
    label: line.slice(start + (line[start] === '!' ? 2 : 1), hrefStart - 2),
    hrefRaw,
    href: unescapeLinkDestination(unwrapAngleHref(hrefRaw)),
    titleSuffix: line.slice(hrefEnd, end - 1),
    start,
    end,
  };
}

export function readWikiLinkAt(line: string, start: number): WikiLinkMatch | null {
  WIKI_AT_RE.lastIndex = start;
  const match = WIKI_AT_RE.exec(line);
  if (!match) return null;
  const link = toWikiLinkMatch(match, start);
  return link?.target === '' && line[start - 1] === '!' ? null : link;
}

export type ReferenceUses = ReadonlyMap<number, { readonly end: number }>;

function scanBalancedLabelLink(
  line: string,
  start: number,
  options: MatchMarkdownLinksOptions | undefined,
  memo: LineMemo,
): MarkdownLinkMatch | null {
  const knownMisses = memo.balancedMisses;
  if (knownMisses?.has(start)) return null;
  const referenceUses = options?.referenceUses;
  const allowImages = options?.nestedBracketLabels ?? false;
  const opening = allowImages && line.startsWith('![', start) ? start + 1 : start;
  if (line[opening] !== '[' || (opening === start && line[start - 1] === '!')) return null;
  const unclosed: number[] = [];
  for (let i = opening + 1; i < line.length; i++) {
    const char = line[i];
    if (char === '\\') {
      if (line[i + 1] === '\n' || line[i + 1] === '\r') break;
      i++;
    } else if (char === '\n' || char === '\r' || char === '`' || char === '<') {
      break;
    } else if (allowImages && char === '!' && line[i + 1] === '[') {
      const imageEnd =
        referenceUses?.get(i)?.end ??
        readWithLabel(line, i, STRICT_LABEL_RE, memo)?.end ??
        readWikiLinkAt(line, i)?.end;
      if (imageEnd === undefined) break;
      i = imageEnd - 1;
    } else if (char === '[') {
      if (readWikiLinkAt(line, i - 1) || line[i - 1] === '!') break;
      if (referenceUses?.has(i)) break;
      unclosed.push(i);
    } else if (char === ']') {
      const closed = unclosed.pop();
      if (closed === undefined) {
        return line[i + 1] === '(' ? readDestination(line, start, i + 2, memo) : null;
      }
      if (line[i + 1] === '(' && readDestination(line, start, i + 2, memo)) break;
      knownMisses?.add(closed);
    }
  }
  if (knownMisses) for (const opener of unclosed) knownMisses.add(opener);
  return null;
}

function readLinkAt(
  line: string,
  start: number,
  options: MatchMarkdownLinksOptions | undefined,
  memo: LineMemo,
): MarkdownLinkMatch | null {
  const plain = readWithLabel(line, start, STRICT_LABEL_RE, memo);
  if (plain) return plain;
  const balanced = scanBalancedLabelLink(line, start, options, memo);
  if (balanced || options?.nestedBracketLabels) return balanced;
  return line.startsWith('[![', start) ? readWithLabel(line, start, BADGE_INNER_RE, memo) : null;
}

export function readMarkdownLinkAt(
  line: string,
  start: number,
  options?: MatchMarkdownLinksOptions,
): MarkdownLinkMatch | null {
  return readLinkAt(line, start, options, { titles: { ends: new Map() } });
}

export function markdownLinkScanner(
  line: string,
  options?: MatchMarkdownLinksOptions,
): (start: number) => MarkdownLinkMatch | null {
  const memo: LineMemo = { balancedMisses: new Set<number>(), titles: { ends: new Map() } };
  return (start) => readLinkAt(line, start, options, memo);
}

export function matchWikiLinks(line: string): WikiLinkMatch[] {
  const matches: WikiLinkMatch[] = [];
  WIKI_SCAN_RE.lastIndex = 0;
  for (const match of line.matchAll(WIKI_SCAN_RE)) {
    const wikiLink = toWikiLinkMatch(match, match.index);
    if (wikiLink) matches.push(wikiLink);
  }
  return matches;
}

export interface MatchMarkdownLinksOptions {
  nestedBracketLabels?: boolean;
  referenceUses?: ReferenceUses;
}

export function matchMarkdownLinks(
  line: string,
  options?: MatchMarkdownLinksOptions,
): MarkdownLinkMatch[] {
  const matches: MarkdownLinkMatch[] = [];
  const linkAt = markdownLinkScanner(line, options);
  const openers = /\\.|!?\[/g;
  for (let opener = openers.exec(line); opener; opener = openers.exec(line)) {
    if (opener[0][0] === '\\') continue;
    const use = options?.referenceUses?.get(opener.index);
    if (use) {
      openers.lastIndex = use.end;
      continue;
    }
    const link = linkAt(opener.index);
    if (link) {
      matches.push(link);
      openers.lastIndex = link.end;
    }
  }
  return matches;
}
