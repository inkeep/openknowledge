import { stripFrontmatter, toWikiLinkSlug } from '@inkeep/openknowledge-core';
import {
  extractFrontmatterScalar,
  normalizeFrontmatterScalar,
  splitFrontmatterLines,
} from '@inkeep/openknowledge-core/extensions/frontmatter';
import { extractPageTitle } from '@inkeep/openknowledge-core/page-title';
import { isScalar, parseDocument } from 'yaml';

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
  return { index, line, value: line.replace(entryKey, '') };
}

function extractCluster(lines: readonly string[]): string | undefined {
  const found = lastFrontmatterEntry(lines, 'cluster');
  if (!found) return undefined;
  const { index, line, value } = found;

  let end = index + 1;
  while (end < lines.length && /^(?:[ \t#]|$|-(?:\s|$))/.test(lines[end])) end++;
  const entry = parseDocument(lines.slice(index, end).join('\n'), { uniqueKeys: false });
  const scalar = entry.get('cluster', true);
  if (
    entry.errors.length === 0 &&
    isScalar(scalar) &&
    scalar.range &&
    scalar.range[1] <= line.length &&
    (scalar.type === 'PLAIN' || scalar.type === 'QUOTE_SINGLE' || scalar.type === 'QUOTE_DOUBLE')
  ) {
    if (scalar.value === null) return undefined;
    return String(scalar.value).trim() || undefined;
  }
  return normalizeFrontmatterScalar(value) || undefined;
}

export function parseFrontmatterMetadata(rawYaml: string): FrontmatterMetadata {
  if (!rawYaml?.trim()) {
    return { cluster: undefined, category: undefined, tags: undefined };
  }

  const lines = splitFrontmatterLines(rawYaml);
  const category = lastFrontmatterEntry(lines, 'category')?.value ?? '';
  return {
    cluster: extractCluster(lines),
    category: normalizeFrontmatterScalar(category) || undefined,
    tags: extractTags(lines),
  };
}

function extractTags(lines: readonly string[]): string[] | undefined {
  const found = lastFrontmatterEntry(lines, 'tags');
  if (!found) return undefined;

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
