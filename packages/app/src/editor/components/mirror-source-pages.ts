import { queryOptions, useQueries, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { createConcurrencyLimiter } from '@/components/command-palette-filters';
import { fetchBrainSearchEntries } from '@/components/command-palette-search';
import { useServerServesSearch } from '@/lib/brain-capabilities';
import { type BrainReadScope, brainReadKey, useBrainReadScope } from '@/lib/data/brain-read-scope';
import { channelReadPolicy, queryClient } from '@/lib/data/query-client';
import { readDocumentContent } from '@/lib/document-content-client';
import { pollWhileActive } from '@/lib/page-polling';
import { mirrorSourcesIn } from './mirror-source-names.ts';

const MIRROR_SOURCE_TAG = 'MirrorSource';
const MIRROR_SOURCE_PAGES_SOUGHT = 100;
const MIRROR_SOURCE_REFRESH_MS = 5_000;
const MIRROR_SOURCE_READS_AT_ONCE = 4;

// precedent #project-scope-as-one-unit app-wide: one limit for the page reads of every open source list. It holds no brain data.
const limitPageReads = createConcurrencyLimiter(MIRROR_SOURCE_READS_AT_ONCE);

const MIRROR_SOURCE_SEARCH = {
  query: MIRROR_SOURCE_TAG,
  limit: MIRROR_SOURCE_PAGES_SOUGHT,
  scopes: ['content'],
  ranking: 'relevance',
} as const;

export function mirrorSourceFilesReadOptions(scope: BrainReadScope) {
  return queryOptions({
    ...channelReadPolicy(['files'], { diagnostic: 'mirror-source-files' }),
    queryKey: brainReadKey(scope, ['brains', 'search'], {
      brainId: scope.brainId,
      ...MIRROR_SOURCE_SEARCH,
    }),
    queryFn: async ({ signal }): Promise<readonly string[] | null> => {
      const { query, ...options } = MIRROR_SOURCE_SEARCH;
      const found = await fetchBrainSearchEntries(query, { ...options, signal });
      return found.rows < MIRROR_SOURCE_PAGES_SOUGHT ? found.pageFiles : null;
    },
    refetchInterval: pollWhileActive(MIRROR_SOURCE_REFRESH_MS),
  });
}

function holdsMirrorSourceReadOptions(scope: BrainReadScope, documentPath: string) {
  return queryOptions({
    ...channelReadPolicy([], { diagnostic: 'mirror-source-page' }),
    queryKey: brainReadKey(scope, ['brains', 'documents', 'content', 'lookup'], {
      brainId: scope.brainId,
      path: documentPath,
      holds: MIRROR_SOURCE_TAG,
    }),
    queryFn: async ({ signal }): Promise<boolean> => {
      const markdown = await limitPageReads(signal, () =>
        readDocumentContent(documentPath, 'mirror-source-page', { signal }),
      );
      if (markdown === null) return true;
      const sources = mirrorSourcesIn(documentPath, markdown);
      return sources.kind !== 'ready' || sources.entries.length > 0;
    },
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
  });
}

type SourceAnswer = 'yes' | 'no' | 'checking';

export function useMirrorSourceFiles(
  listed: (offers: (documentPath: string) => boolean) => readonly string[],
): { readonly answerFor: (documentPath: string) => SourceAnswer; readonly noneFound: boolean } {
  const scope = useBrainReadScope();
  const served = useServerServesSearch();
  const [sought, setSought] = useState<ReadonlySet<string>>(new Set());
  const search = useQuery({ ...mirrorSourceFilesReadOptions(scope), enabled: served }, queryClient);
  const found = (served && search.data) || [];
  const reads = useQueries(
    {
      queries: found.map((path) => ({
        ...holdsMirrorSourceReadOptions(scope, path),
        enabled: sought.has(path),
      })),
    },
    queryClient,
  );
  const readOf = new Map(found.map((path, index) => [path, reads[index]]));
  const searchAnswered = served && !search.isError && Boolean(search.data);

  const answerFor = (documentPath: string): SourceAnswer => {
    if (search.isLoading && search.errorUpdateCount === 0) return 'checking';
    if (!searchAnswered) return 'yes';
    const read = readOf.get(documentPath);
    if (read === undefined || read.data === false) return 'no';
    return read.data || read.errorUpdateCount > 0 ? 'yes' : 'checking';
  };

  const unsought = listed((path) => readOf.has(path) && answerFor(path) !== 'no').filter(
    (path) => !sought.has(path),
  );
  if (unsought.length > 0) setSought(new Set([...sought, ...unsought]));

  return {
    answerFor,
    noneFound: searchAnswered && found.every((path) => answerFor(path) === 'no'),
  };
}
