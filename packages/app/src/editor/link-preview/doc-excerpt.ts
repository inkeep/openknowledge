import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import { decodeEntityRefs } from '@inkeep/openknowledge-core/markdown/entity-ref-guard';
import { graphemePrefix } from '@inkeep/openknowledge-core/utils/grapheme-clip';
import {
  type PageBlocks,
  type PageHeading,
  pageBlocks,
} from '@inkeep/openknowledge-core/utils/heading-scan';
import { getHeadingSlug, toWikiLinkSlug } from '@inkeep/openknowledge-core/utils/slug';

export interface DocExcerptOptions {
  anchor?: string | null;
  maxLines?: number;
  maxChars?: number;
}

const DEFAULT_MAX_LINES = 3;
const DEFAULT_MAX_CHARS = 240;

const MAX_SCAN_LINES = 400;

const IMAGE_OR_LINKED_IMAGE_RE = /\[?!\[[^\]]*\]\([^)]*\)(?:\]\([^)]*\))?/g;

const LITERAL_RE = /\\([!-/:-@[-`{}~])|(?<!`)(`{1,3})(?!`)(.*?[^`])\2(?!`)/g;

export function extractDocExcerpt(markdown: string, options: DocExcerptOptions = {}): string {
  const maxLines = options.maxLines ?? DEFAULT_MAX_LINES;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const anchor = options.anchor?.trim() || null;

  const { body } = stripFrontmatter(markdown);
  const lines = body.split('\n').map(stripCarriageReturn);

  const linesToParse = anchor ? lines : lines.slice(0, 2 * MAX_SCAN_LINES);
  const page = pageBlocks(linesToParse.join('\n'));

  const sectionLines = anchor ? collectSection(lines, page, anchor, maxLines) : null;
  const collected = sectionLines ?? collectDocHead(lines, page, maxLines);

  return joinExcerpt(collected, maxChars);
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

function collectDocHead(lines: string[], page: PageBlocks, maxLines: number): string[] {
  const out: string[] = [];
  let started = false;
  const scanLimit = Math.min(lines.length, MAX_SCAN_LINES);
  for (let i = 0; i < scanLimit && out.length < maxLines; i++) {
    if (page.codeLines.has(i)) continue;
    if (page.headingLevels.has(i)) {
      if (started) break;
      continue;
    }
    const text = stripLineMarkup(lines[i] ?? '');
    if (!text) continue;
    out.push(text);
    started = true;
  }
  return out;
}

function collectSection(
  lines: string[],
  page: PageBlocks,
  anchor: string,
  maxLines: number,
): string[] | null {
  const heading = findHeadingForAnchor(page.headings, anchor);
  if (!heading) return null;

  const out: string[] = [];
  const headingText = stripLineMarkup(`# ${heading.text}`);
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
    const text = stripLineMarkup(lines[i] ?? '');
    if (text) out.push(text);
  }
  return out;
}

function findHeadingForAnchor(
  headings: readonly PageHeading[],
  anchor: string,
): PageHeading | undefined {
  const anchorSlug = toWikiLinkSlug(anchor);
  const isTarget = (slug: string) => slug !== '' && (slug === anchor || slug === anchorSlug);
  const rawSlugCounts = new Map<string, number>();
  return (
    headings.find(({ slug }) => isTarget(slug)) ??
    headings.find(({ text }) => isTarget(getHeadingSlug(text, rawSlugCounts)))
  );
}

export function stripLineMarkup(rawLine: string): string {
  if (isStructuralLine(rawLine)) return '';

  let line = rawLine.replaceAll('\0', '\uFFFD');
  line = line.replace(/^\s*(?:>\s?)+/, '');
  if (/^\s*#{1,6}\s/.test(line)) line = line.trimEnd().replace(/(?<!\S)#+$/, '');
  line = line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+|#{1,6}\s+)/, '');
  if (/^\s*\|/.test(line)) line = line.replaceAll('\\|', '|');

  const literals: string[] = [];
  line = line.replace(LITERAL_RE, (_match, escaped?: string, _fence?: string, code = '') => {
    literals.push(escaped ?? code.replace(/^ (.+) $/, '$1'));
    return `\0${literals.length - 1}\0`;
  });

  line = line.replace(/!\[\[[^\]]*\]\]/g, '');
  if (line.replace(IMAGE_OR_LINKED_IMAGE_RE, '').trim() === '') return '';
  line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
  line = line.replace(/\[\[([^\]]+)\]\]/g, (_match, inner: string) => wikiLinkDisplay(inner));
  line = line.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1');
  line = line.replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1');
  line = line.replace(/\*\*\*([^*]+)\*\*\*/g, '$1');
  line = line.replace(/\*\*([^*]+)\*\*/g, '$1');
  line = line.replace(/\*([^*]+)\*/g, '$1');
  line = line.replace(/___([^_]+)___/g, '$1');
  line = line.replace(/__([^_]+)__/g, '$1');
  line = line.replace(/(^|[^A-Za-z0-9])_([^_]+)_(?![A-Za-z0-9])/g, '$1$2');
  line = line.replace(/~~([^~]+)~~/g, '$1');
  line = line.replace(/<((?:https?|mailto):[^>]+)>/g, '$1');
  line = line.replace(/<br\b[^>]*>/gi, ' ');
  line = line.replace(/<\/?[A-Za-z][^>]*>/g, '');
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
