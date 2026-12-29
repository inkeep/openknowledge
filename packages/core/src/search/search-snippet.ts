import { stripFrontmatter } from '../extensions/frontmatter.ts';
import { markdownToPlainText } from '../markdown/plain-text.ts';

export const SEARCH_EXCERPT_BEFORE = 160;
export const SEARCH_EXCERPT_LENGTH = 480;
const CONTEXT_BEFORE = 80;
const CONTEXT_AFTER = 120;
export const SCRIPTS_WITHOUT_WORD_SPACES = String.raw`\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}`;
const FIRST_WORD = new RegExp(
  String.raw`[\p{L}\p{N}_](?:[\p{L}\p{N}_]|(?=\p{M})[${SCRIPTS_WITHOUT_WORD_SPACES}])*`,
  'u',
);
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

export function searchSnippetTerm(query: string): string | undefined {
  // oxlint-disable-next-line ok/no-document-name-guess -- a search snippet highlights the query term, which drops an extension typed into it
  const normalized = query
    .trim()
    .replace(/\.(?:md|mdx)$/i, '')
    .toLowerCase();
  if (!normalized) return undefined;
  return normalized.match(FIRST_WORD)?.[0] ?? normalized;
}

export function searchSnippet(markdown: string, term: string | undefined): string | undefined {
  if (term === undefined) return undefined;
  const lower = markdown.toLowerCase();
  if (!lower.includes(term)) return undefined;
  const bodyFrom = stripFrontmatter(markdown).frontmatter.length;
  const match = findMatch(markdown, lower, term, bodyFrom);
  const start = Math.max(bodyFrom, (match?.start ?? bodyFrom) - SEARCH_EXCERPT_BEFORE);
  return searchSnippetFromExcerpt(markdown.slice(start, start + SEARCH_EXCERPT_LENGTH), term);
}

export function searchSnippetFromExcerpt(
  excerpt: string,
  term: string | undefined,
): string | undefined {
  const text = markdownToPlainText(excerpt);
  return (term === undefined ? undefined : snippetWindow(text, term)) ?? snippetLead(text);
}

export function searchSnippetWithPhrase(
  excerpt: string,
  phrases: readonly string[],
): string | undefined {
  const text = markdownToPlainText(excerpt).replace(/\s+/g, ' ');
  for (const phrase of phrases) {
    const window = snippetWindow(text, phrase);
    if (window !== undefined) return window;
  }
  return undefined;
}

function findMatch(text: string, lower: string, term: string, from = 0) {
  const aligned = lower.length === text.length;
  let folded = aligned ? from : text.slice(0, from).toLowerCase().length;
  const index = lower.indexOf(term, folded);
  if (index < 0) return undefined;
  const limit = index + term.length;
  if (aligned) return { start: index, end: limit };

  let start = from;
  let end = from;
  for (const char of text.slice(from)) {
    if (folded >= limit) break;
    if (folded <= index) start = end;
    folded += char.toLowerCase().length;
    end += char.length;
  }
  return { start, end };
}

function snippetWindow(text: string, term: string): string | undefined {
  const match = findMatch(text, text.toLowerCase(), term);
  if (match === undefined) return undefined;
  const start = Math.max(0, match.start - CONTEXT_BEFORE);
  const end = Math.min(text.length, match.end + CONTEXT_AFTER);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < text.length ? '…' : '';
  return readable(`${prefix}${text.slice(start, end).replace(/\s+/g, ' ').trim()}${suffix}`);
}

function snippetLead(text: string): string | undefined {
  const lead = text.replace(/\s+/g, ' ').trim();
  if (!lead) return undefined;
  const end = Math.min(lead.length, CONTEXT_BEFORE + CONTEXT_AFTER);
  return readable(`${lead.slice(0, end)}${end < lead.length ? '…' : ''}`);
}

function readable(snippet: string): string {
  return snippet.replace(LONE_SURROGATE, '�');
}
