import { brainKey, identityOf } from '@inkeep/openknowledge-core/names';
import { queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import { useState, useSyncExternalStore } from 'react';
import type { PlacePages } from '@/components/acp/doc-path-links-context';
import {
  indexPageFilenames,
  type ListedPageFilenames,
  type PageListContextValue,
} from '@/components/PageListContext';
import { documentIndexOf, listedDocumentPaths } from '@/editor/document-index';
import type { AgentThreadClient } from '@/lib/acp/thread-client';
import { type BrainApiConnection, connectBrainApi } from '@/lib/brain-api-support';
import type { BrainListingSource } from '@/lib/brain-listing';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import type { ShownBrain } from '@/lib/brain-scope';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { readRootOf } from '@/lib/data/brain-read-scope';
import type { DeviceBrainRef } from '@/lib/data/clients/clients';
import { operationQueryKey } from '@/lib/data/operation-key';
import { queryClient } from '@/lib/data/query-client';
import { ResourceError, retryTransientOnceWhileOnline } from '@/lib/data/resource-error';
import { startDocumentListRequest } from '@/lib/document-list-requests';
import { nameLocalBrainRequest } from '@/lib/local-brain-request';
import { useActivePageAccountId } from '@/lib/page-account';
import { readSavedPageList } from '@/lib/saved-page-list';
import { localBrainsBridge, newWaiterId } from './window-bridge';

type ListableBrain = Extract<ShownBrain, { readonly kind: 'local' | 'cloud' }>;

async function openedServerOrigin(brain: DeviceBrainRef, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  const localBrains = localBrainsBridge();
  const waiterId = newWaiterId();
  const leave = () => void localBrains.leave({ waiterId });
  signal.addEventListener('abort', leave, { once: true });
  try {
    const answer = await localBrains.open({ waiterId, brainId: brain.brainId });
    if (answer.kind === 'ready') return answer.origin;
    const reason = answer.kind === 'failed' ? answer.failure.kind : answer.kind;
    throw new ResourceError(`The server of brain ${brain.brainId} did not open: ${reason}.`, {
      status: null,
      source: 'client',
    });
  } finally {
    signal.removeEventListener('abort', leave);
  }
}

async function connectToLocalBrain(
  brain: DeviceBrainRef,
  signal: AbortSignal,
): Promise<BrainApiConnection> {
  const [origin, { createPublicApiClient, PUBLIC_API_CLIENT_TIMEOUT_MS }] = await Promise.all([
    openedServerOrigin(brain, signal),
    import('@inkeep/openknowledge-core/public-api'),
  ]);
  return {
    brainId: brain.brainId,
    api: createPublicApiClient({
      connection: { connectionType: APP_CONNECTION_TYPE },
      validation: 'except-outputs',
      origin,
      timeoutMs: PUBLIC_API_CLIENT_TIMEOUT_MS,
      fetch: (url, init) =>
        fetch(url, { ...nameLocalBrainRequest(init, brain.brainId), credentials: 'omit' }),
    }),
  };
}

function listingSourceOf(shown: ListableBrain, signal: AbortSignal): BrainListingSource {
  return {
    identity: ['held-place', brainKey(identityOf(shown.brain)), accountIdOf(shown)],
    connect: () =>
      shown.kind === 'local'
        ? connectToLocalBrain(shown.brain, signal)
        : connectBrainApi('except-outputs', {
            readBinding: { brain: shown, dataPath: null, brainId: shown.brain.brainId },
          }),
  };
}

function accountIdOf(shown: ListableBrain): string | null {
  return shown.kind === 'cloud' ? shown.brain.account.accountId : null;
}

async function readPlacePages(shown: ListableBrain, signal: AbortSignal): Promise<PlacePages> {
  const request = startDocumentListRequest();
  const { listEntriesFrom } = await loadBrainListing();
  const { entries } = await listEntriesFrom(
    listingSourceOf(shown, signal),
    { recursive: true },
    signal,
    shown.kind === 'cloud' ? () => readSavedPageList(shown.brain) : undefined,
  );
  return {
    documentIndex: documentIndexOf(listedDocumentPaths(entries), true),
    listedPageFilenames: indexPageFilenames(entries, request, undefined),
  };
}

const FOLDER_SYNC_FOLLOW_UP_MS = 2_000;

function placePagesReadOptions(shown: ListableBrain | null, lastStopAt: number) {
  return queryOptions({
    queryKey: [
      ...readRootOf(shown ?? undefined),
      ...operationQueryKey(['brains', 'files', 'list'], {
        brainId: shown?.brain.brainId ?? null,
        recursive: true,
      }),
      lastStopAt,
      'place-pages',
    ],
    queryFn: shown === null ? skipToken : ({ signal }) => readPlacePages(shown, signal),
    staleTime: Number.POSITIVE_INFINITY,
    refetchInterval: ({ state }) =>
      lastStopAt > 0 && state.status === 'success' && state.dataUpdateCount === 1
        ? FOLDER_SYNC_FOLLOW_UP_MS
        : false,
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
    meta: { diagnostic: 'held-place-pages' },
  });
}

interface ListedPages {
  readonly pages: PlacePages;
  readonly shownSinceStop: number | null;
}

export function useHeldPlacePages({
  client,
  shown,
  live,
  presented,
  pageList,
  listedPageFilenames,
}: {
  readonly client: AgentThreadClient;
  readonly shown: ShownBrain | null;
  readonly live: boolean;
  readonly presented: boolean;
  readonly pageList: PageListContextValue | null;
  readonly listedPageFilenames: ListedPageFilenames | undefined;
}): PlacePages | null {
  const lastStopAt = useSyncExternalStore(
    client.subscribe,
    client.getLastStopAt,
    client.getLastStopAt,
  );
  const [listed, setListed] = useState<ListedPages | null>(null);
  if (
    live &&
    pageList !== null &&
    !pageList.loading &&
    pageList.listed &&
    (listed?.pages.documentIndex !== pageList.documentIndex ||
      listed.pages.listedPageFilenames !== listedPageFilenames)
  )
    setListed({
      pages: { documentIndex: pageList.documentIndex, listedPageFilenames },
      shownSinceStop: listedPageFilenames === undefined ? null : lastStopAt,
    });

  const accountId = useActivePageAccountId();
  const listable = shown?.kind === 'local' || shown?.kind === 'cloud' ? shown : null;
  const reachable =
    listable?.kind === 'local' || (listable !== null && accountIdOf(listable) === accountId);
  const shownSinceStop = listed?.shownSinceStop ?? null;
  const reading =
    !live && presented && reachable && (shownSinceStop === null || shownSinceStop < lastStopAt);
  const { data } = useQuery(
    { ...placePagesReadOptions(listable, lastStopAt), enabled: reading, subscribed: reading },
    queryClient,
  );
  if (reading && data !== undefined && data !== listed?.pages)
    setListed({ pages: data, shownSinceStop });
  return listed?.pages ?? null;
}
