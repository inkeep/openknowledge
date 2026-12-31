import { fileNameTitle } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import {
  isSearchBudgetReason,
  type SearchBudgetReason,
} from '@inkeep/openknowledge-core/public-api';
import { BRAIN_SEARCH_QUERY_MAX_LENGTH } from '@inkeep/openknowledge-core/public-api-values';
import type { SearchScope } from '@inkeep/openknowledge-core/schemas/api';
import {
  type BrainSearchCorpus,
  type BrainSearchDocument,
  type BrainSearchRanking,
  brainSearchBasename,
  createBrainSearchCorpus,
  createBrainSearchDocument,
  letterSpellings,
  searchKey,
  splitLetters,
} from '@inkeep/openknowledge-core/search/brain-search';
import { isHiddenPath } from '@inkeep/openknowledge-core/util/doc-name';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { callBrainApi, connectBrainApi } from '@/lib/brain-api-support';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { hashFromDocOrArtifactName, hashFromDocPath } from '@/lib/doc-hash';
import { nameKey } from '@/lib/name-key';
import { nameWordMatcher, searchNames } from '@/lib/name-search';
import { publicApiCall, warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { toDate } from '@/lib/time';
import type { PageMeta } from './PageListContext';

export interface BrainEntry {
  kind: 'file' | 'folder';
  path: string;
  documentPath?: DocumentPath;
  docId?: string;
  name: string;
  title?: string;
  docExt?: string;
  modifiedTs?: number;
  bodyIndexed?: boolean;
}

export function documentEntryHash(entry: Pick<BrainEntry, 'path' | 'documentPath'>): string {
  return entry.documentPath === undefined
    ? hashFromDocOrArtifactName(entry.path)
    : hashFromDocPath(entry.documentPath);
}

export interface BrainSearchEntry extends BrainEntry {
  snippet?: string;
}

interface HighlightSegment {
  text: string;
  match: boolean;
  start: number;
}

interface BrainEntrySearchCorpus {
  positionById: ReadonlyMap<string, number>;
  corpus: BrainSearchCorpus;
}

export const EMPTY_QUERY_NAV_LIMIT = 20;
const MATCH_QUERY_NAV_LIMIT = 50;
export const API_SEARCH_LIMIT = 50;
export const EMPTY_SEARCH_REFRESH_MS = [6_000, 6_000, 18_000, 30_000] as const;
export const COMMAND_PALETTE_SEARCH_TIMEOUT_MS = 3000;
export const COMMAND_PALETTE_SEARCH_WARMING_POLL_MS = 600;
export const COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS = 20;
export const COMMAND_PALETTE_SEARCH_MAX_BRAIN_ID_POLLS = 5;
export const COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS = 120_000;

export class SearchTimedOutError extends Error {
  constructor() {
    super(`The search was not answered within ${COMMAND_PALETTE_SEARCH_TIMEOUT_MS} ms.`);
    this.name = 'SearchTimedOutError';
  }
}

export async function withinSearchTime<Answer>(
  ask: (signal: AbortSignal) => Promise<Answer>,
): Promise<Answer> {
  const limit = new AbortController();
  const timedOut = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    const error = new SearchTimedOutError();
    limit.abort(error);
    timedOut.reject(error);
  }, COMMAND_PALETTE_SEARCH_TIMEOUT_MS);
  try {
    return await Promise.race([ask(limit.signal), timedOut.promise]);
  } finally {
    clearTimeout(timer);
  }
}

let cachedEntrySearchCorpus: BrainEntrySearchCorpus | null = null;

registerBrainScopeReset(() => {
  cachedEntrySearchCorpus = null;
});

function normalize(value: string): string {
  return value.trim().toLowerCase();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function queryTerms(query: string): string[] {
  const normalized = query.trim();
  if (!normalized) return [];
  return [...new Set(normalized.split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
}

export function isFoundByName(
  { path, title = '' }: { readonly path: string; readonly title?: string },
  query: string,
): boolean {
  const names = searchKey(`${title} ${fileNameTitle(brainSearchBasename(path))}`);
  return queryTerms(searchKey(fileNameTitle(query.trim()))).every((word) => names.includes(word));
}

export function buildWorkspaceEntries(
  pages: ReadonlySet<string>,
  folderPaths: ReadonlySet<string>,
  pageTitles: ReadonlyMap<string, string> = new Map(),
  pageMeta: ReadonlyMap<string, PageMeta> = new Map(),
  filePaths: ReadonlySet<string> = new Set(),
): BrainEntry[] {
  const entries: BrainEntry[] = [];
  const seenFilePaths = new Set<string>();

  for (const path of pages) {
    seenFilePaths.add(path);
    const meta = pageMeta.get(path);
    const modifiedAt = toDate(meta?.modified)?.getTime();
    const title = pageTitles.get(path);
    entries.push({
      kind: 'file',
      path,
      name: brainSearchBasename(path),
      ...(title && { title }),
      ...(meta?.docId && { docId: meta.docId }),
      ...(meta?.docExt && { docExt: meta.docExt }),
      ...(modifiedAt !== undefined && { modifiedTs: modifiedAt }),
    });
  }
  for (const path of filePaths) {
    if (seenFilePaths.has(path)) continue;
    seenFilePaths.add(path);
    entries.push({
      kind: 'file',
      path,
      name: brainSearchBasename(path),
      bodyIndexed: false,
    });
  }
  for (const path of folderPaths) {
    entries.push({ kind: 'folder', path, name: brainSearchBasename(path) });
  }

  entries.sort((a, b) => {
    const pathCompare = a.path.localeCompare(b.path);
    if (pathCompare !== 0) return pathCompare;
    if (a.kind === b.kind) return 0;
    return a.kind === 'folder' ? -1 : 1;
  });

  return entries;
}

function searchKind(entry: BrainEntry): BrainSearchDocument['kind'] {
  return entry.kind === 'folder' ? 'folder' : entry.bodyIndexed === false ? 'file' : 'page';
}

function toSearchDocument(entry: BrainEntry): BrainSearchDocument {
  return createBrainSearchDocument({
    kind: searchKind(entry),
    path: entry.path,
    title: entry.title ?? entry.name,
    modifiedTs: entry.modifiedTs,
  });
}

function refreshEntryDates(
  documents: readonly BrainSearchDocument[],
  entries: readonly BrainEntry[],
): boolean {
  if (documents.length !== entries.length) return false;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const document = documents[i];
    if (
      document.path !== entry.path ||
      document.kind !== searchKind(entry) ||
      document.title !== ((entry.title ?? entry.name).trim() || document.name)
    ) {
      return false;
    }
    const modifiedTs = entry.modifiedTs ?? 0;
    if (document.modifiedTs !== modifiedTs) {
      document.modifiedTs = Number.isFinite(modifiedTs) ? modifiedTs : 0;
    }
  }
  return true;
}

function getCachedBrainEntrySearchCorpus(entries: readonly BrainEntry[]): BrainEntrySearchCorpus {
  if (
    cachedEntrySearchCorpus &&
    refreshEntryDates(cachedEntrySearchCorpus.corpus.documents, entries)
  ) {
    return cachedEntrySearchCorpus;
  }
  const documents = entries.map(toSearchDocument);
  cachedEntrySearchCorpus = {
    corpus: createBrainSearchCorpus(documents),
    positionById: new Map(documents.map((document, i) => [document.id, i])),
  };
  return cachedEntrySearchCorpus;
}

export function searchWorkspaceEntries(
  entries: readonly BrainEntry[],
  query: string,
  limit = MATCH_QUERY_NAV_LIMIT,
): BrainEntry[] {
  const normalizedQuery = normalize(query);
  if (!normalizedQuery) return entries.slice(0, EMPTY_QUERY_NAV_LIMIT);

  const { corpus, positionById } = getCachedBrainEntrySearchCorpus(entries);
  return searchNames(corpus, normalizedQuery, {
    intent: 'omnibar',
    limit,
  }).flatMap(({ document }) => {
    const position = positionById.get(document.id);
    return position === undefined ? [] : [entries[position]];
  });
}

function hasExactName(entry: BrainEntry, query: string) {
  const key = searchKey(query);
  return (
    searchKey(entry.name) === key ||
    searchKey(entry.path) === key ||
    (!!entry.docId &&
      (searchKey(fileNameTitle(entry.name)) === key || searchKey(entry.title ?? '') === key))
  );
}

export function leadsByName(
  entry: BrainEntry,
  query: string,
  matchesWords = nameWordMatcher(query),
) {
  const match = matchesWords(entry);
  return hasExactName(entry, query) || (!!match && match !== 'swap');
}

export function computeVisibleSearchResults({
  query,
  searchResults,
  fallbackSearchResults,
  chosen,
  searchStatus,
}: {
  query: string;
  searchResults: readonly BrainSearchEntry[];
  fallbackSearchResults: readonly BrainEntry[];
  chosen?: string;
  searchStatus: PaletteSearchStatus;
}): readonly BrainSearchEntry[] {
  const answered = searchStatus === 'success';
  if (!answered && !searchResults.length) return fallbackSearchResults;

  const matchesWords = nameWordMatcher(query);
  const names: BrainSearchEntry[] = [];
  for (const entry of fallbackSearchResults) {
    const same = searchResults.find((row) =>
      entry.docId && row.docId
        ? entry.docId === row.docId
        : entry.kind === row.kind && entry.path === row.path,
    );
    if (!same && searchResults.some((row) => row.kind === entry.kind && row.path === entry.path))
      continue;
    if (entry.docId || entry.bodyIndexed === false || entry.kind === 'folder') {
      if (isHiddenPath(entry.path) || !(isFoundByName(entry, query) || matchesWords(entry)))
        continue;
    } else if (answered || (!same && searchKey(fileNameTitle(entry.name)) !== searchKey(query))) {
      continue;
    }
    names.push(same ?? entry);
  }

  const first = names[0];
  const top = searchResults[0];
  const lead =
    first &&
    leadsByName(first, query, matchesWords) &&
    (hasExactName(first, query) || !(top && hasExactName(top, query)));
  const throughChoice = chosen
    ? names.findIndex((row) => `${row.kind} ${row.path}` === chosen) + 1
    : 0;
  const head = answered ? names.slice(0, throughChoice || (lead ? 1 : 0)) : names;
  const ordered = new Map<string, BrainSearchEntry>();
  for (const row of [...head, ...searchResults, ...names]) {
    const key = `${row.kind} ${row.path}`;
    if (!ordered.has(key)) ordered.set(key, row);
  }
  return [...ordered.values()];
}

function inEverySpelling(term: string): string {
  return splitLetters(term)
    .map((letter) => `(?:${letterSpellings(letter).map(escapeRegExp).join('|')})`)
    .join('');
}

export function splitTextByQueryMatches(text: string, query: string): HighlightSegment[] {
  const words = [
    ...queryTerms(searchKey(query)).map((word) => ({ word, pattern: inEverySpelling(word) })),
    ...queryTerms(query).map((word) => ({ word, pattern: escapeRegExp(word) })),
  ].sort((a, b) => b.word.normalize('NFD').length - a.word.normalize('NFD').length);
  if (words.length === 0 || text.length === 0) return [{ text, match: false, start: 0 }];

  const regex = new RegExp(
    `(?:${words.map(({ pattern }) => pattern).join('|')})[\\u0300-\\u036f\\u3099\\u309a]*`,
    'gi',
  );
  const segments: HighlightSegment[] = [];
  let lastIndex = 0;
  for (const match of text.matchAll(regex)) {
    const index = match.index ?? 0;
    if (index > lastIndex) {
      segments.push({ text: text.slice(lastIndex, index), match: false, start: lastIndex });
    }
    segments.push({ text: match[0], match: true, start: index });
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) {
    segments.push({ text: text.slice(lastIndex), match: false, start: lastIndex });
  }
  return segments.length > 0 ? segments : [{ text, match: false, start: 0 }];
}

interface BrainSearchRow {
  id?: unknown;
  kind?: unknown;
  path?: unknown;
  title?: unknown;
  snippet?: unknown;
}

interface BrainSearchApiResponse {
  items: readonly unknown[];
  truncated?: unknown;
}

function readableSearchAnswer(answer: unknown): answer is BrainSearchApiResponse {
  return (
    typeof answer === 'object' &&
    answer !== null &&
    !Array.isArray(answer) &&
    Array.isArray((answer as { items?: unknown }).items)
  );
}

function searchRow(row: unknown): BrainSearchRow | null {
  return typeof row === 'object' && row !== null && !Array.isArray(row) ? row : null;
}

export interface BrainSearchFetchResult {
  entries: BrainSearchEntry[];
  pageFiles: string[];
  rows: number;
  truncated: boolean;
}

function toBrainSearchEntry(answer: unknown): BrainSearchEntry | null {
  const row = searchRow(answer);
  if (
    row === null ||
    (row.kind !== 'document' && row.kind !== 'folder' && row.kind !== 'asset') ||
    typeof row.path !== 'string' ||
    row.path === ''
  ) {
    return null;
  }
  const kind = row.kind === 'folder' ? 'folder' : 'file';
  return {
    kind,
    path: row.path,
    ...(row.kind === 'document' && { documentPath: DocumentPathSchema.parse(row.path) }),
    ...(row.kind === 'document' && typeof row.id === 'string' && row.id && { docId: row.id }),
    name: brainSearchBasename(row.path),
    ...(row.kind === 'asset' && { bodyIndexed: false }),
    ...(typeof row.title === 'string' && row.title && { title: row.title }),
    ...(typeof row.snippet === 'string' && row.snippet && { snippet: row.snippet }),
  };
}

const ALL_SEARCH_SCOPES: readonly SearchScope[] = ['document', 'folder', 'content', 'asset'];

const SEARCH = publicApiCall((api) => api.brains.search);

export function brainSearchQuery(query: string): string {
  return query.trim().slice(0, BRAIN_SEARCH_QUERY_MAX_LENGTH).trim();
}

export function brainSearchRequest(
  query: string,
  limit: number = API_SEARCH_LIMIT,
  ranking: BrainSearchRanking = 'navigation',
  scopes: readonly SearchScope[] = ALL_SEARCH_SCOPES,
) {
  return {
    query: brainSearchQuery(query),
    intent: 'full_text' as const,
    ranking,
    scopes: [...scopes],
    limit,
  };
}

const MENTION_PAGES_LIMIT = 50;

export const MENTION_PAGES_SEARCH = {
  limit: MENTION_PAGES_LIMIT + 1,
  ranking: 'relevance',
  scopes: ['content'],
} as const;

export function mentionPagesRequest(userId: string) {
  const { limit, ranking, scopes } = MENTION_PAGES_SEARCH;
  return brainSearchRequest(userId, limit, ranking, scopes);
}

export function readMentionPages(answer: Pick<BrainSearchFetchResult, 'entries'>): {
  entries: BrainSearchEntry[];
  truncated: boolean;
} {
  const pages = answer.entries.filter(
    (entry) => entry.kind === 'file' && entry.bodyIndexed !== false,
  );
  return {
    entries: pages.slice(0, MENTION_PAGES_LIMIT),
    truncated: pages.length > MENTION_PAGES_LIMIT,
  };
}

export function readBrainSearchAnswer(payload: unknown): BrainSearchFetchResult {
  if (!readableSearchAnswer(payload)) {
    warnUnreadablePublicApiResponse('search', SEARCH.procedure, null, ['items']);
    throw new Error('The search answer did not carry an items list.');
  }
  return {
    entries: payload.items.map(toBrainSearchEntry).filter((entry) => !!entry),
    pageFiles: payload.items.flatMap((answer) => {
      const row = searchRow(answer);
      return row?.kind === 'document' && typeof row.path === 'string' ? [row.path] : [];
    }),
    rows: payload.items.length,
    truncated: payload.truncated === true,
  };
}

export async function fetchBrainSearchEntries(
  query: string,
  options: {
    signal?: AbortSignal;
    limit?: number;
    scopes?: readonly SearchScope[];
    ranking?: BrainSearchRanking;
    observe?: (response: Response) => void;
    beforeSend?: () => void;
  } = {},
): Promise<BrainSearchFetchResult> {
  const request = brainSearchRequest(query, options.limit, options.ranking, options.scopes);
  if (!request.query) return { entries: [], pageFiles: [], rows: 0, truncated: false };

  const project = await connectBrainApi('except-outputs', {
    observe: options.observe,
    beforeSend: options.beforeSend,
  });
  const payload: unknown = await callBrainApi(SEARCH, project, (search, projectId) =>
    search({ brainId: projectId, ...request }, { signal: options.signal }),
  );
  return readBrainSearchAnswer(payload);
}

export const COMMAND_RANK_LABEL_WORD_START = 0;
const COMMAND_RANK_LABEL_INSIDE_WORD = 1;
const COMMAND_RANK_KEYWORD_ONLY = 2;

function commandTermRank(label: string, keywordText: string, term: string): number | null {
  if (new RegExp(`(?:^|[^\\p{L}\\p{M}\\p{N}])${escapeRegExp(term)}`, 'u').test(label)) {
    return COMMAND_RANK_LABEL_WORD_START;
  }
  if (label.includes(term)) return COMMAND_RANK_LABEL_INSIDE_WORD;
  if (keywordText.includes(term)) return COMMAND_RANK_KEYWORD_ONLY;
  return null;
}

export function rankCommandQuery(
  label: string,
  query: string,
  keywords: readonly string[] = [],
): number | null {
  const normalizedQuery = normalize(query);
  if (!normalizedQuery) return COMMAND_RANK_LABEL_WORD_START;
  const normalizedLabel = normalize(label);
  const keywordText = normalize(keywords.join(' '));
  let rank = COMMAND_RANK_LABEL_WORD_START;
  for (const term of queryTerms(normalizedQuery)) {
    const ranks = [
      commandTermRank(normalizedLabel, keywordText, term),
      commandTermRank(
        normalizedLabel.normalize('NFC'),
        keywordText.normalize('NFC'),
        term.normalize('NFC'),
      ),
      commandTermRank(nameKey(normalizedLabel), nameKey(keywordText), nameKey(term)),
    ].filter((termRank) => termRank !== null);
    if (ranks.length === 0) return null;
    rank = Math.max(rank, Math.min(...ranks));
  }
  return rank;
}

export function firstWordIn(query: string): (seen: string) => boolean {
  const [first] = normalize(query).split(/\s+/);
  const match = nameWordMatcher(first);
  return (seen) => ['whole', 'prefix'].includes(match({ name: seen, path: '' }) ?? '');
}

export function rankRows<T>(
  rows: readonly T[],
  query: string,
  matchText: (row: T) => { label: string; keywords: readonly string[]; beside?: string },
): { row: T; rank: number; isNamed: boolean }[] {
  const typed = normalize(query).normalize('NFC');
  const holdsFirstWord = firstWordIn(query);
  return rows
    .flatMap((row) => {
      const { label, keywords, beside = '' } = matchText(row);
      const rank = rankCommandQuery(label, query, keywords);
      return rank === null
        ? []
        : [
            {
              row,
              rank,
              exact: normalize(label).normalize('NFC') === typed,
              isNamed: holdsFirstWord(`${label} ${beside}`),
            },
          ];
    })
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        Number(b.isNamed) - Number(a.isNamed) ||
        Number(b.exact) - Number(a.exact),
    );
}

export function filterNames<T>(
  rows: readonly T[],
  query: string,
  names: (row: T) => [string, ...string[]],
) {
  return rankRows(rows, query, (row) => {
    const [label, ...keywords] = names(row);
    return { label, keywords };
  }).map(({ row }) => row);
}

export type OmnibarSearchHintMode =
  | 'idle'
  | 'content'
  | 'name-only'
  | 'empty'
  | 'server-outdated'
  | 'not-ready'
  | 'paused'
  | 'disabled'
  | 'unavailable'
  | SearchRefusalHint
  | 'failed';

export type SearchRefusalHint = 'refused-too-broad' | 'refused-too-long';

export type SearchStopStatus =
  | 'not-ready'
  | 'paused'
  | 'disabled'
  | 'unavailable'
  | SearchRefusalHint;

export type PaletteSearchStatus =
  | 'idle'
  | 'loading'
  | 'warming'
  | 'success'
  | SearchStopStatus
  | 'error';

export function searchStopStatus(status: PaletteSearchStatus): SearchStopStatus | undefined {
  switch (status) {
    case 'idle':
    case 'loading':
    case 'warming':
    case 'success':
    case 'error':
      return undefined;
    default:
      return status;
  }
}

export const SEARCH_REFUSAL_MESSAGE = {
  'refused-too-broad': msg`This search matches too much of the brain to check. Search for whole words, or use fewer word fragments or fewer excluded terms.`,
  'refused-too-long': msg`This search is too long or too complex to check. Use fewer or more specific words.`,
} as const satisfies Record<SearchRefusalHint, MessageDescriptor>;

export const SEARCH_DISABLED_MESSAGE = msg`Search is turned off in this brain.`;

export const SEARCH_REFUSAL_HINT = {
  work_cap: 'refused-too-broad',
  terms: 'refused-too-long',
  length: 'refused-too-long',
  fuzzy: 'refused-too-long',
  sql_size: 'refused-too-long',
} as const satisfies Record<SearchBudgetReason, SearchRefusalHint>;

export function searchRefusalHint(reason: string): SearchRefusalHint {
  return isSearchBudgetReason(reason) ? SEARCH_REFUSAL_HINT[reason] : 'refused-too-long';
}

export const SEARCH_HINT_REPLACES_EMPTY_ROW = {
  idle: false,
  content: false,
  'name-only': false,
  empty: false,
  'server-outdated': true,
  'not-ready': true,
  paused: true,
  disabled: true,
  unavailable: true,
  'refused-too-broad': true,
  'refused-too-long': true,
  failed: true,
} as const satisfies Record<OmnibarSearchHintMode, boolean>;

export function classifyOmnibarSearchHint(
  query: string,
  visibleResults: readonly (BrainEntry | BrainSearchEntry)[],
  options: {
    serverOutdated?: boolean;
    pending?: boolean;
    stopped?: SearchStopStatus | 'failed';
  } = {},
): OmnibarSearchHintMode {
  if (query.trim() === '') return 'idle';
  if (options.serverOutdated) return 'server-outdated';
  if (options.stopped) return options.stopped;
  if (visibleResults.length === 0) return options.pending ? 'idle' : 'empty';
  for (const entry of visibleResults) {
    if ('snippet' in entry && typeof entry.snippet === 'string' && entry.snippet.length > 0) {
      return 'content';
    }
  }
  return 'name-only';
}
