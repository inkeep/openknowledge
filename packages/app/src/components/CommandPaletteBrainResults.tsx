import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { type Query, useQueries } from '@tanstack/react-query';
import { type ReactNode, useState } from 'react';
import { createPortal } from 'react-dom';
import { HighlightedText } from '@/components/CommandPaletteHighlightedText';
import {
  BrainSearchDisabledError,
  BrainSearchRefusedError,
  BrainSearchWaitError,
  type PaletteBrainPagesFilter,
  paletteBrainFilterPagesQuery,
  paletteBrainSearchQuery,
} from '@/components/command-palette-brain-search';
import {
  BRAIN_QUERY_PREFIX,
  brainResultKey,
  mergeBrainResults,
  PALETTE_BRAINS_SEARCH_MAX_ROWS,
  PALETTE_BRAINS_SEARCH_PER_BRAIN,
  type PaletteBrainResult,
  type PaletteSearchBrain,
} from '@/components/command-palette-filters';
import {
  API_SEARCH_LIMIT,
  type BrainSearchEntry,
  EMPTY_SEARCH_REFRESH_MS,
  filterNames,
  SEARCH_REFUSAL_MESSAGE,
  type SearchRefusalHint,
} from '@/components/command-palette-search';
import { renderEntityName } from '@/components/entity-name';
import { FileEntryIcon } from '@/components/file-entry-icon';
import type {
  PaletteBrainDiscovery,
  PaletteBrainPages,
  PaletteBrainSearch,
} from '@/components/palette-brain-switch';
import { UserText } from '@/components/UserText';
import { CommandGroup, CommandItem } from '@/components/ui/command';
import { useCancelIdleReads } from '@/components/use-cancel-idle-reads';
import { queryClient } from '@/lib/data/query-client';
import { pollWhileActive } from '@/lib/page-polling';
import { renderLocalizedMessage } from '@/lib/render-localized-message';

function canLookAgain(error: unknown): boolean {
  return (
    error === null ||
    (error instanceof BrainSearchWaitError && error.serverWaitMs !== undefined) ||
    classifyPublicApiError(error).source === 'transport'
  );
}

const refreshEmptySearch = pollWhileActive(({ state }: Query<PaletteBrainPages>) =>
  state.fetchStatus === 'idle' && state.data?.entries.length === 0 && canLookAgain(state.error)
    ? (EMPTY_SEARCH_REFRESH_MS[state.dataUpdateCount + state.errorUpdateCount - 1] ?? false)
    : false,
);

interface BrainAnswer {
  readonly data: PaletteBrainPages | undefined;
  readonly isPending: boolean;
  readonly isError: boolean;
  readonly error: unknown;
}

function summarizeAnswers(brains: readonly PaletteSearchBrain[], answers: readonly BrainAnswer[]) {
  const found = new Map<string, readonly BrainSearchEntry[]>();
  let searching = 0;
  let unanswered = 0;
  let disabled = 0;
  let preparing = 0;
  let truncated = false;
  let refusal: SearchRefusalHint | null = null;
  for (const [index, brain] of brains.entries()) {
    const answer = answers[index];
    if (answer === undefined) continue;
    if (answer.isError && answer.data === undefined) {
      if (answer.error instanceof BrainSearchRefusedError) refusal ??= answer.error.hint;
      else if (answer.error instanceof BrainSearchDisabledError) disabled += 1;
      else if (
        answer.error instanceof BrainSearchWaitError &&
        answer.error.reason === 'index_building'
      )
        preparing += 1;
      else unanswered += 1;
    } else if (answer.data !== undefined) {
      found.set(brain.key, answer.data.entries);
      truncated ||= answer.data.truncated;
    } else if (answer.isPending) {
      searching += 1;
    }
  }
  return { found, searching, unanswered, disabled, preparing, truncated, refusal };
}

function narrowedPages(
  found: ReadonlyMap<string, readonly BrainSearchEntry[]>,
  text: string,
): ReadonlyMap<string, readonly BrainSearchEntry[]> {
  if (!text.trim()) return found;
  return new Map(
    [...found].map(([key, entries]) => [
      key,
      filterNames(entries, text, (p) => [p.title ?? p.name, p.path]),
    ]),
  );
}

function countPages(found: ReadonlyMap<string, readonly BrainSearchEntry[]>): number {
  return [...found.values()].reduce((count, entries) => count + entries.length, 0);
}

function sameKeys(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((key, index) => key === right[index]);
}

export function CommandPaletteBrainResults({
  query,
  brains,
  scopeName,
  stale,
  closing,
  capNoticeSlot,
  brainSearch,
  filter,
  onOpen,
}: {
  query: string;
  brains: readonly PaletteSearchBrain[];
  scopeName: string | null;
  stale: boolean;
  closing: boolean;
  capNoticeSlot: HTMLElement | null;
  brainSearch: PaletteBrainSearch;
  filter?: PaletteBrainPagesFilter;
  onOpen: (brainKey: string, entry: BrainSearchEntry) => void;
}) {
  const { t } = useLingui();
  const filters = brainSearch.filters;
  const everyBrain = scopeName === null;
  const searchLimit = everyBrain ? PALETTE_BRAINS_SEARCH_PER_BRAIN : API_SEARCH_LIMIT;
  const subject =
    filter === undefined
      ? `search\n${query}`
      : `${filter.kind}\n${filter.kind === 'tag' ? filter.name : filter.userId}`;
  const searchId = `${everyBrain ? 'all' : (brains[0]?.key ?? '')}\n${subject}`;
  const [shown, setShown] = useState<{ searchId: string; keys: readonly string[] }>({
    searchId,
    keys: [],
  });
  const searchQuery = (brainKey: string, enabled: boolean) => {
    const search = paletteBrainSearchQuery(brainSearch, brainKey, query, searchLimit, enabled);
    return {
      ...search,
      refetchInterval: shown.keys.length === 0 ? refreshEmptySearch : (false as const),
      retry: (failures: number, error: unknown) =>
        queryClient.getQueryData(search.queryKey) === undefined && search.retry(failures, error),
    };
  };
  const pagesQuery = (brainKey: string, enabled: boolean) =>
    filter === undefined || filters === undefined
      ? searchQuery(brainKey, enabled)
      : paletteBrainFilterPagesQuery(filters, brainKey, filter, enabled);
  const searched = filter === undefined && query === '' ? [] : brains;
  const superseded = stale || closing;
  const answers = useQueries(
    { queries: searched.map((brain) => pagesQuery(brain.key, !superseded)) },
    queryClient,
  );
  const {
    found: answered,
    searching,
    unanswered,
    disabled,
    preparing,
    truncated,
    refusal,
  } = summarizeAnswers(searched, answers);
  const found = narrowedPages(answered, filter?.text ?? '');

  useCancelIdleReads(
    searched.map((brain) => pagesQuery(brain.key, false).queryKey),
    superseded,
  );

  const rows = mergeBrainResults(
    brains,
    found,
    new Set(shown.searchId === searchId ? shown.keys : []),
    everyBrain ? PALETTE_BRAINS_SEARCH_MAX_ROWS : Number.POSITIVE_INFINITY,
  );
  const rowKeys = rows.map(brainResultKey);
  const foundCount = countPages(found);
  if (shown.searchId !== searchId || !sameKeys(shown.keys, rowKeys)) {
    setShown({ searchId, keys: rowKeys });
  }

  const matchText = filter === undefined ? query : filter.text;
  const brainPrefix = BRAIN_QUERY_PREFIX;
  const tagDocsName = filter?.kind === 'tag' ? filter.name : '';
  const name = filter?.kind === 'mention' ? filter.name : '';
  const heading = (): ReactNode => {
    if (filter?.kind === 'tag') return t`Docs tagged #${tagDocsName}`;
    if (filter?.kind === 'mention') return t`Docs mentioning ${name}`;
    if (scopeName === null) return t`Search in all brains`;
    return renderLocalizedMessage(msg({ message: 'Search in {shownScope}' }), {
      shownScope: renderEntityName(scopeName),
    });
  };
  const noPagesLine = (): string => {
    if (countPages(answered) > 0) return t`No matches.`;
    if (filter?.kind === 'tag') return t`No docs registered under #${tagDocsName}.`;
    if (filter?.kind === 'mention') return t`No docs mention ${name}.`;
    return t`No matches.`;
  };
  const listIsCut = rows.length < foundCount || (filter === undefined && truncated);
  const oneBrainListsMore =
    everyBrain &&
    (rows.length < foundCount ||
      answers.some(({ data }) => data?.truncated && data.entries.length >= searchLimit));
  const capNotice = () => {
    if (filter !== undefined)
      return (
        <Trans>
          More pages match than this list shows. Remove the filter and pick one brain, or type more
          specific words.
        </Trans>
      );
    if (!oneBrainListsMore)
      return <Trans>There are more matches than this list shows. Use more specific words.</Trans>;
    return (
      <Trans>
        There are more matches than this list shows. Type{' '}
        <code dir="ltr" translate="no">
          {brainPrefix}
        </code>{' '}
        to search one brain, or use more specific words.
      </Trans>
    );
  };
  const statusLines = (): string[] => {
    if (!everyBrain && brains.length === 0)
      return [t`This brain is not available for search. Pick another brain.`];
    const cutList =
      filter !== undefined && truncated
        ? [t`This list can be incomplete, because a brain has more entries than one answer holds.`]
        : [];
    if (searching > 0 || (stale && rows.length === 0)) return [t`Searching`, ...cutList];
    const lines: string[] = [];
    if (refusal !== null) lines.push(t(SEARCH_REFUSAL_MESSAGE[refusal]));
    if (preparing > 0) lines.push(t`Search is still being prepared. Try again in a few minutes.`);
    if (disabled > 0)
      lines.push(
        everyBrain
          ? t`Search is turned off in some brains, so their pages are not searched.`
          : t`Search is turned off in this brain.`,
      );
    if (unanswered > 0)
      lines.push(
        everyBrain
          ? t`Some brains could not be searched. Try again later.`
          : t`This brain could not be searched. Try again later.`,
      );
    if (lines.length === 0 && rows.length === 0) lines.push(noPagesLine());
    return [...lines, ...cutList];
  };

  const resultItem = (row: PaletteBrainResult) => {
    const { brain, entry } = row;
    const key = brainResultKey(row);
    return (
      <CommandItem
        key={key}
        value={`brain-result ${key}`}
        data-search-result={!superseded && filter === undefined}
        disabled={superseded}
        onSelect={() => onOpen(brain.key, entry)}
        data-testid={`command-palette-brain-result-${entry.path}`}
        className="items-start"
      >
        <FileEntryIcon
          bodyIndexed={entry.bodyIndexed}
          className="mt-0.5 size-4"
          docExt={entry.docExt}
          kind={entry.kind}
          path={entry.path}
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <UserText className="truncate font-medium">
            <HighlightedText
              query={matchText}
              text={entry.title ?? escapeNameForDisplay(entry.name)}
            />
          </UserText>
          <UserText className="truncate text-muted-foreground text-xs">
            <HighlightedText query={matchText} text={escapeNameForDisplay(entry.path)} />
          </UserText>
          {entry.snippet ? (
            <UserText
              translate="yes"
              className="max-h-10 overflow-hidden text-muted-foreground text-xs leading-relaxed"
            >
              <HighlightedText query={matchText} text={entry.snippet} />
            </UserText>
          ) : null}
        </div>
      </CommandItem>
    );
  };

  const brainGroups = everyBrain
    ? brains
        .map((brain) => ({ brain, results: rows.filter((row) => row.brain.key === brain.key) }))
        .filter(({ results }) => results.length > 0)
    : [];

  return (
    <>
      {listIsCut && capNoticeSlot !== null ? createPortal(capNotice(), capNoticeSlot) : null}
      {brainGroups.length > 0 ? (
        brainGroups.map(({ brain, results }) => (
          <CommandGroup
            key={brain.key}
            heading={
              <UserText translate="no" className="block truncate">
                {brain.name}
              </UserText>
            }
          >
            {results.map(resultItem)}
          </CommandGroup>
        ))
      ) : (
        <CommandGroup heading={heading()} data-testid="command-palette-brains-results">
          {rows.map(resultItem)}
        </CommandGroup>
      )}
      <CommandGroup
        searchPending={
          !closing && filter === undefined && (stale || (searching > 0 && rows.length === 0))
        }
      >
        <div
          role="status"
          className="flex flex-col gap-1 px-2 py-1.5 text-muted-foreground text-xs empty:sr-only empty:p-0"
          data-testid="command-palette-brains-status"
        >
          {statusLines().map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
      </CommandGroup>
    </>
  );
}

export function CommandPaletteBrainDiscoveryStatus({ status, settingUp }: PaletteBrainDiscovery) {
  if (status === 'ready' && settingUp === 0) return null;
  return (
    <div
      role="status"
      className="flex flex-col gap-1 px-4 py-1.5 text-muted-foreground text-xs"
      data-testid="command-palette-brains-discovery"
    >
      {status === 'loading' ? (
        <p>
          <Trans>Loading the brains of this workspace.</Trans>
        </p>
      ) : null}
      {status === 'failed' ? (
        <p>
          <Trans>
            The brains of this workspace could not be loaded, so pages are not searched.
          </Trans>
        </p>
      ) : null}
      {status === 'outdated' ? (
        <p>
          <Trans>The list of brains could not be refreshed, so a new brain can be missing.</Trans>
        </p>
      ) : null}
      {settingUp > 0 ? (
        <p>
          <Trans>Brains that are still being set up are not searched.</Trans>
        </p>
      ) : null}
    </div>
  );
}
