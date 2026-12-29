import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { getWikiLinkText, parseWikiLink } from '@inkeep/openknowledge-core/extensions/wiki-link';
import { withoutMarkdownComments } from '@inkeep/openknowledge-core/markdown';
import { decodeEntityRefs } from '@inkeep/openknowledge-core/markdown/entity-ref-guard';
import { isTag } from '@inkeep/openknowledge-core/markdown/raw-html';
import { cardText } from '@inkeep/openknowledge-core/publish-card';
import { graphemePrefix } from '@inkeep/openknowledge-core/utils/grapheme-clip';
import {
  findMarkdownHeading,
  type PageBlocks,
  type PageHeading,
  pageBlocks,
  resolveHeadingMentions,
  withoutSlideSettings,
} from '@inkeep/openknowledge-core/utils/heading-scan';
import { getHeadingSlug, toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';
import { mirrorSourceNameFromAnchor } from '@/lib/doc-hash';

export interface DocExcerptOptions {
  anchor?: string | null;
  maxLines?: number;
  maxChars?: number;
}

const DEFAULT_MAX_LINES = 3;
const DEFAULT_MAX_CHARS = 240;

const MAX_SCAN_LINES = 400;

const TARGET = String.raw`\((?:(?:[^()]|\([^()]*\))*|[^)]*)\)`;
const IMAGE_OR_LINKED_IMAGE_RE = new RegExp(
  String.raw`\[?!\[[^\]]*\]${TARGET}(?:\]${TARGET})?`,
  'g',
);
const IMAGE_RE = new RegExp(String.raw`!\[([^\]]*)\]${TARGET}`, 'g');
const LINK_RE = new RegExp(String.raw`\[([^\]]*)\]${TARGET}`, 'g');

const TABLE_DIVIDER_RE = /^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/;

const LIST_ITEM_RE = /^(?:[-*+]|\d+[.)])\s/;

const LIST_NUMBER_OR_LETTER_RE = /(?<=^[ \t>*+-]*)\d+[.)](?=[ \t])|([^\s!-/:-@[-`{-~])/gu;
const TRACE_LETTER = '\u{A66E}';

const TAG_RE =
  /<(\/?)([A-Za-z][\w.:-]*)(?![\w.:-])((?:"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\}|[^<>"'{}])*)>/g;

const BLOCK_NAME_RE = /(?:^|\s)(?:id|name)\s*=\s*\{?\s*(["'`]?)(.*?)\1(?=[\s}/]|$)/g;

const LITERAL_RE = /\\([!-/:-@[-`{}~])|(?<!`)(`{1,3})(?!`)(.*?[^`])\2(?!`)/g;

export function extractDocExcerpt(
  content: string,
  options: DocExcerptOptions = {},
): string | { missingHeading: string } {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const anchor = options.anchor?.trim() || null;

  const markdown = withoutSlideSettings(content);
  const body = bodyWithoutComments(markdown);
  const lines = body.split('\n').map(stripCarriageReturn);

  const linesToParse = anchor ? lines : lines.slice(0, 2 * MAX_SCAN_LINES);
  const page = pageBlocks(linesToParse.join('\n'));

  const hasComments = body !== stripFrontmatter(markdown).body;
  const heading =
    anchor &&
    (hasComments
      ? findShownHeading(markdown, page, anchor)
      : findHeadingForAnchor(page.headings, anchor, body));
  if (anchor && !heading && !namesBlock(linesToParse, page, anchor))
    return { missingHeading: anchor };
  if (heading === 'hidden') return '';

  const markup = pageMarkup(linesToParse, page);
  const excerpt = (reading: PageMarkup) =>
    joinExcerpt(
      heading
        ? collectSection(lines, page, reading, heading, maxLines)
        : collectDocHead(lines, page, reading, maxLines),
      maxChars,
    );

  return excerpt({ ...markup, skipsStruckText: true }) || excerpt(markup);
}

export function bodyWithoutComments(markdown: string): string {
  const { frontmatter } = stripFrontmatter(markdown);
  return withoutMarkdownComments(markdown).slice(frontmatter.length);
}

export function extractSourceExcerpt(source: string): string {
  const lines = source.split('\n', MAX_SCAN_LINES).filter((line) => line.trim() !== '');
  return joinExcerpt(lines.slice(0, DEFAULT_MAX_LINES), DEFAULT_MAX_CHARS);
}

function joinExcerpt(lines: string[], maxChars: number): string {
  const joined = lines.join(' ').replace(/\s+/g, ' ').trim();
  if (joined.length <= maxChars) return joined;
  return `${graphemePrefix(joined, maxChars).trimEnd()}…`;
}

function stripCarriageReturn(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

interface PageMarkup {
  readonly tableRows: ReadonlySet<number>;
  readonly closedTags: ReadonlySet<string>;
  readonly skipsStruckText?: boolean;
}

function cellCount(row: string): number {
  return row
    .replace(/\\./g, ' ')
    .replace(/^\||\|$/g, '')
    .split('|').length;
}

export function pageMarkup(lines: readonly string[], page: PageBlocks): PageMarkup {
  const tableRows = new Set<number>();
  const closedTags = new Set<string>();
  const rowAt = (at: number): string => {
    if (page.codeLines.has(at) || page.headingLevels.has(at)) return '';
    return (lines[at] ?? '').replace(/^[\s>]+/, '').trimEnd();
  };
  for (const [at, line] of lines.entries()) {
    if (page.codeLines.has(at)) continue;
    for (const [, name = ''] of line.replace(LITERAL_RE, '').matchAll(/<\/([A-Za-z][\w.:-]*)/g))
      closedTags.add(name);
    const [header, divider] = [rowAt(at - 1), rowAt(at)];
    if (tableRows.has(at) || !header.includes('|') || !divider.includes('|')) continue;
    if (!TABLE_DIVIDER_RE.test(divider) || cellCount(header) !== cellCount(divider)) continue;
    tableRows.add(at - 1).add(at);
    for (let next = at + 1; ; next++) {
      const row = rowAt(next);
      if (!row.includes('|') || LIST_ITEM_RE.test(row)) break;
      tableRows.add(next);
    }
  }
  return { tableRows, closedTags };
}

function collectDocHead(
  lines: string[],
  page: PageBlocks,
  markup: PageMarkup,
  maxLines: number,
): string[] {
  const out: string[] = [];
  let started = false;
  const scanLimit = Math.min(lines.length, MAX_SCAN_LINES);
  for (let i = 0; i < scanLimit && out.length < maxLines; i++) {
    if (page.codeLines.has(i)) continue;
    if (page.headingLevels.has(i)) {
      if (started) break;
      continue;
    }
    const text = stripLineMarkup(lines[i] ?? '', markup, { at: i });
    if (!text) continue;
    out.push(text);
    started = true;
  }
  return out;
}

function collectSection(
  lines: string[],
  page: PageBlocks,
  markup: PageMarkup,
  heading: PageHeading,
  maxLines: number,
): string[] {
  const out: string[] = [];
  const headingText = stripLineMarkup(`# ${heading.text}`, markup);
  if (headingText) out.push(headingText);

  const sectionStart = heading.lastLine + 1;
  const scanLimit = Math.min(lines.length, sectionStart + MAX_SCAN_LINES);
  for (let i = sectionStart; i < scanLimit && out.length < maxLines; i++) {
    if (page.codeLines.has(i)) continue;
    const level = page.headingLevels.get(i);
    if (level !== undefined) {
      if (level <= heading.level) break;
      continue;
    }
    const text = stripLineMarkup(lines[i] ?? '', markup, { at: i });
    if (text) out.push(text);
  }
  return out;
}

function namesBlock(lines: readonly string[], page: PageBlocks, anchor: string): boolean {
  const names = [anchor, toWikiLinkSlug(anchor), mirrorSourceNameFromAnchor(anchor)];
  const markup = lines
    .filter((_line, at) => !page.codeLines.has(at))
    .join('\n')
    .replace(LITERAL_RE, (literal) => (literal.includes('<') ? '' : literal));
  return [...markup.matchAll(TAG_RE)].some(
    ([, , tag, attributes = '']) =>
      tag !== 'Mirror' &&
      [...attributes.matchAll(BLOCK_NAME_RE)].some(([, , name = '']) => names.includes(name)),
  );
}

function findShownHeading(
  markdown: string,
  shown: PageBlocks,
  anchor: string,
): PageHeading | 'hidden' | undefined {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const target = findHeadingForAnchor(pageBlocks(body).headings, anchor, body);
  if (!target) return;
  const lines = body.split('\n');
  for (let at = target.line; at <= target.lastLine; at++)
    lines[at] = withTracedTitle(lines[at] ?? '');
  const traced = pageBlocks(bodyWithoutComments(frontmatter + lines.join('\n')));
  return shown.headings.find(({ text }, nth) => text !== traced.headings[nth]?.text) ?? 'hidden';
}

function withTracedTitle(line: string): string {
  return line.replace(LIST_NUMBER_OR_LETTER_RE, (match, letter?: string) =>
    letter === undefined ? match : TRACE_LETTER,
  );
}

function findHeadingForAnchor(
  headings: readonly PageHeading[],
  anchor: string,
  markdown: string,
): PageHeading | undefined {
  const anchorSlug = toWikiLinkSlug(anchor);
  const isTarget = (slug: string) => slug !== '' && (slug === anchor || slug === anchorSlug);
  const rawSlugCounts = new Map<string, number>();
  return (
    findMarkdownHeading(headings, anchor, markdown) ??
    headings.find(({ text }) => isTarget(getHeadingSlug(text, rawSlugCounts)))
  );
}

function withoutTags(line: string, closedTags: ReadonlySet<string>): string {
  return line
    .replace(/<br\b[^>]*>/gi, ' ')
    .replace(TAG_RE, (tag, slash: string, name: string, rest: string) =>
      isTag([slash, name, rest], closedTags) ? '' : tag,
    );
}

export function stripLineMarkup(
  rawLine: string,
  page: PageMarkup,
  { at, mentionName }: { at?: number; mentionName?: (userId: string) => string } = {},
): string {
  if (isStructuralLine(rawLine)) return '';

  let line = rawLine.replaceAll('\0', '\uFFFD');
  line = line.replace(/^\s*(?:>\s?)+/, '');
  if (/^\s*#{1,6}\s/.test(line)) line = line.trimEnd().replace(/(?<!\S)#+$/, '');
  line = line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)/, '');
  if (at !== undefined && page.tableRows.has(at)) line = line.replaceAll('\\|', '|');

  const literals: string[] = [];
  const setAside = (literal: string) => `\0${literals.push(literal) - 1}\0`;
  line = line.replace(LITERAL_RE, (_match, escaped?: string, _fence?: string, code = '') =>
    setAside(escaped ?? code.replace(/^ (.+) $/, '$1')),
  );
  if (mentionName !== undefined)
    line = resolveHeadingMentions(line, (userId) => setAside(mentionName(userId)));

  line = line.replace(/!\[\[[^\]]*\]\]/g, '');
  if (line.replace(IMAGE_OR_LINKED_IMAGE_RE, '').trim() === '') return '';
  line = line.replace(IMAGE_RE, '$1');
  line = line.replace(/\[\[([^\]]+)\]\]/g, (_match, inner: string) => wikiLinkDisplay(inner));
  line = line.replace(LINK_RE, '$1');
  line = line.replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1');
  line = line.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  line = line.replace(/\*\*([^*]+)\*\*/g, '$1');
  line = line.replace(/\*([^*]+)\*/g, '$1');
  line = line.replace(/___([^_]+)___/g, '$1');
  line = line.replace(/__([^_]+)__/g, '$1');
  line = line.replace(/(^|[^A-Za-z0-9])_([^_]+)_(?![A-Za-z0-9])/g, '$1$2');
  line = cardText(
    line
      .split(/~~(?!\s)([^~]+)(?<!\s)~~/)
      .map((part, nth) => (page.skipsStruckText && nth % 2 === 1 ? null : part)),
  );
  line = line.replace(/<((?:https?|mailto):[^>]+|[^\s<>@]+@[^\s<>]+)>/g, '$1');
  line = withoutTags(line, page.closedTags);
  line = line.replace(/\\\|/g, '|');

  return line
    .split('\0')
    .map((part, index) =>
      index % 2 === 0 ? decodeEntityRefs(part) : (literals[Number(part)] ?? ''),
    )
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

function wikiLinkDisplay(inner: string): string {
  if (inner.startsWith('#')) {
    const link = parseWikiLink(`[[${inner}]]`);
    if (link) return getWikiLinkText(link);
  }
  const pipeIndex = inner.indexOf('|');
  if (pipeIndex >= 0) {
    const alias = inner.slice(pipeIndex + 1).trim();
    if (alias) return alias;
  }
  const target = pipeIndex >= 0 ? inner.slice(0, pipeIndex) : inner;
  return (target.split('#')[0] ?? '').trim();
}

function isStructuralLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  if (/^([-*_])(?:[ \t]*\1){2,}$/.test(trimmed)) return true;
  if (/^=+$/.test(trimmed)) return true;
  return false;
}
