import { stripFrontmatter, toWikiLinkSlug } from '@inkeep/openknowledge-core';
import {
  extractFrontmatterScalar,
  normalizeFrontmatterScalar,
  splitFrontmatterLines,
} from '@inkeep/openknowledge-core/extensions/frontmatter';
import { splitFrontmatterTagNames } from '@inkeep/openknowledge-core/frontmatter/tags';
import { extractPageTitle } from '@inkeep/openknowledge-core/page-title';
import { isScalar, isSeq, parseDocument, type Scalar } from 'yaml';

export {
  extractDeclaredPageTitle,
  extractFirstHeading,
  extractPageTitle,
} from '@inkeep/openknowledge-core/page-title';

export interface PageIdentity {
  documentPath: string;
  title: string;
  aliases: string[];
  matchLabels: string[];
  normalizedMatchLabels: string[];
}

function parseInlineAliases(value: string): string[] {
  const items: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;

  for (const char of value) {
    if (quote) {
      current += char;
      if (char === quote) quote = null;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }

    if (char === ',') {
      const normalized = normalizeFrontmatterScalar(current);
      if (normalized) items.push(normalized);
      current = '';
      continue;
    }

    current += char;
  }

  const normalized = normalizeFrontmatterScalar(current);
  if (normalized) items.push(normalized);
  return items;
}

function dedupeExact(values: readonly string[]): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    if (!value || seen.has(value)) continue;
    seen.add(value);
    result.push(value);
  }
  return result;
}

export function extractPageAliases(content: string): string[] {
  const { frontmatter } = stripFrontmatter(content);
  if (!frontmatter) return [];

  const lines = splitFrontmatterLines(frontmatter);
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index]?.match(/^aliases:\s*(.*)$/);
    if (!match) continue;

    const value = match[1]?.trim() ?? '';
    if (value) {
      if (value.startsWith('[') && value.endsWith(']')) {
        return dedupeExact(parseInlineAliases(value.slice(1, -1)));
      }
      const alias = normalizeFrontmatterScalar(value);
      return alias ? [alias] : [];
    }

    const aliases: string[] = [];
    for (let nextIndex = index + 1; nextIndex < lines.length; nextIndex += 1) {
      const nextLine = lines[nextIndex];
      if (!nextLine?.trim()) continue;
      if (/^\s*-\s+/.test(nextLine)) {
        const alias = normalizeFrontmatterScalar(nextLine.replace(/^\s*-\s+/, ''));
        if (alias) aliases.push(alias);
        continue;
      }
      if (/^[^\s][^:]*:\s*/.test(nextLine)) break;
      break;
    }
    return dedupeExact(aliases);
  }

  return [];
}

const ICON_VALUE_LENGTH_CAP = 2048;

// STOP: stored heads keep the icon this derives, so a change to the rule must bump LINK_INDEX_VERSION to re-derive them.
export function extractPageIcon(content: string): string | undefined {
  const { frontmatter } = stripFrontmatter(content);
  const icon = extractFrontmatterScalar(frontmatter, 'icon');
  if (!icon || icon.length > ICON_VALUE_LENGTH_CAP) return undefined;
  return icon;
}

const BLOCK_SCALAR_INDICATOR = /^[>|][+-]?\d*$/;

function extractSingleLineScalar(content: string, key: string): string | undefined {
  const { frontmatter } = stripFrontmatter(content);
  const value = extractFrontmatterScalar(frontmatter, key);
  if (!value || BLOCK_SCALAR_INDICATOR.test(value)) return undefined;
  return value;
}

export function extractPageDescription(content: string): string | undefined {
  return extractSingleLineScalar(content, 'description');
}

export function extractPageType(content: string): string | undefined {
  return extractSingleLineScalar(content, 'type');
}

export interface FrontmatterMetadata {
  cluster: string | undefined;
  category: string | undefined;
  tags: string[] | undefined;
}

function lastFrontmatterEntry(lines: readonly string[], key: string) {
  const entryKey = new RegExp(`^(?:${key}|"${key}"|'${key}')[ \\t]*:`);
  const index = lines.findLastIndex((line) => entryKey.test(line));
  if (index === -1) return undefined;
  const line = lines[index];

  let end = index + 1;
  while (end < lines.length && /^(?:[ \t#\]]|$|-(?:\s|$))/.test(lines[end])) end++;
  const entry = parseDocument(lines.slice(index, end).join('\n'), {
    uniqueKeys: false,
    prettyErrors: false,
  });
  const node: unknown = entry.errors.length === 0 ? entry.get(key, true) : undefined;
  return {
    index,
    value: line.replace(entryKey, ''),
    node,
    scalar: isScalar(node) && isWrittenOn(line, node) ? node : undefined,
  };
}

function isWrittenOn(line: string, { range, type }: Scalar): boolean {
  return (
    !!range &&
    range[1] <= line.length &&
    (type === 'PLAIN' || type === 'QUOTE_SINGLE' || type === 'QUOTE_DOUBLE')
  );
}

function writtenText({ source }: Scalar): string {
  return source?.trim() ?? '';
}

function extractScalar(
  lines: readonly string[],
  key: string,
  textOf: (scalar: Scalar) => string,
): string | undefined {
  const found = lastFrontmatterEntry(lines, key);
  if (!found) return undefined;
  return (
    (found.scalar ? textOf(found.scalar) : normalizeFrontmatterScalar(found.value)) || undefined
  );
}

export function parseFrontmatterMetadata(rawYaml: string): FrontmatterMetadata {
  if (!rawYaml?.trim()) {
    return { cluster: undefined, category: undefined, tags: undefined };
  }

  const lines = splitFrontmatterLines(rawYaml);
  return {
    cluster: extractScalar(lines, 'cluster', ({ value }) => String(value ?? '').trim()),
    category: extractScalar(lines, 'category', writtenText),
    tags: extractTags(lines),
  };
}

function extractTags(lines: readonly string[]): string[] | undefined {
  const found = lastFrontmatterEntry(lines, 'tags');
  if (!found) return undefined;

  if (found.scalar) {
    const tags = splitFrontmatterTagNames(writtenText(found.scalar));
    return tags.length > 0 ? tags : undefined;
  }
  if (isSeq(found.node) && found.node.items.every((item) => isScalar(item))) {
    const tags = found.node.items.map(writtenText).filter((tag) => tag !== '');
    return tags.length > 0 ? tags : undefined;
  }

  const value = found.value.trim();
  if (value) {
    if (value.startsWith('[') && value.endsWith(']')) {
      const items = parseInlineAliases(value.slice(1, -1));
      return items.length > 0 ? items : undefined;
    }
    const scalar = normalizeFrontmatterScalar(value);
    return scalar ? [scalar] : undefined;
  }

  const items: string[] = [];
  for (const line of lines.slice(found.index + 1)) {
    if (!line.trim()) continue;
    if (!/^\s*-\s+/.test(line)) break;
    const item = normalizeFrontmatterScalar(line.replace(/^\s*-\s+/, ''));
    if (item) items.push(item);
  }
  return items.length > 0 ? items : undefined;
}

export function extractPageIdentity(content: string, documentPath: string): PageIdentity {
  const title = extractPageTitle(content, documentPath);
  const aliases = extractPageAliases(content);
  const matchLabels = dedupeExact([title, ...aliases]);

  const normalizedMatchLabels: string[] = [];
  const seenSlugs = new Set<string>();
  for (const label of matchLabels) {
    const slug = toWikiLinkSlug(label);
    if (!slug || seenSlugs.has(slug)) continue;
    seenSlugs.add(slug);
    normalizedMatchLabels.push(slug);
  }

  return {
    documentPath,
    title,
    aliases,
    matchLabels,
    normalizedMatchLabels,
  };
}
