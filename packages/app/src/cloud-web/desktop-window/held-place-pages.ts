import { brainKey, identityOf } from '@inkeep/openknowledge-core/names';
import { onlineManager, queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import type { PlacePages } from '@/components/acp/doc-path-links-context';
import {
  indexPageFilenames,
  type ListedPageFilenames,
  type PageListContextValue,
} from '@/components/PageListContext';
import { documentIndexOf, listedDocumentPaths } from '@/editor/document-index';
import { type BrainApiConnection, connectBrainApi } from '@/lib/brain-api-support';
import type { BrainListingSource } from '@/lib/brain-listing';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import type { ShownBrain } from '@/lib/brain-scope';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { readRootOf } from '@/lib/data/brain-read-scope';
import type { DeviceBrainRef } from '@/lib/data/clients/clients';
import { operationQueryKey } from '@/lib/data/operation-key';
import { queryClient } from '@/lib/data/query-client';
import { ResourceError } from '@/lib/data/resource-error';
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

function retryFailedListingOnce(failureCount: number, error: Error): boolean {
  return (
    failureCount < 1 &&
    onlineManager.isOnline() &&
    error instanceof ResourceError &&
    error.transient &&
    error.status !== 429
  );
}

function placePagesReadOptions(shown: ListableBrain | null) {
  return queryOptions({
    queryKey: [
      ...readRootOf(shown ?? undefined),
      ...operationQueryKey(['brains', 'files', 'list'], {
        brainId: shown?.brain.brainId ?? null,
        recursive: true,
      }),
      'place-pages',
    ],
    queryFn: shown === null ? skipToken : ({ signal }) => readPlacePages(shown, signal),
    staleTime: Number.POSITIVE_INFINITY,
    networkMode: 'offlineFirst',
    retry: retryFailedListingOnce,
    meta: { diagnostic: 'held-place-pages' },
  });
}

export function useHeldPlacePages({
  shown,
  live,
  presented,
  pageList,
  listedPageFilenames,
}: {
  readonly shown: ShownBrain | null;
  readonly live: boolean;
  readonly presented: boolean;
  readonly pageList: PageListContextValue | null;
  readonly listedPageFilenames: ListedPageFilenames | undefined;
}): PlacePages | null {
  const [lastShown, setLastShown] = useState<PlacePages | null>(null);
  if (
    live &&
    pageList !== null &&
    !pageList.loading &&
    pageList.listed &&
    (lastShown?.documentIndex !== pageList.documentIndex ||
      lastShown.listedPageFilenames !== listedPageFilenames)
  )
    setLastShown({ documentIndex: pageList.documentIndex, listedPageFilenames });

  const accountId = useActivePageAccountId();
  const listable = shown?.kind === 'local' || shown?.kind === 'cloud' ? shown : null;
  const reachable =
    listable?.kind === 'local' || (listable !== null && accountIdOf(listable) === accountId);
  const listedWhileShown = lastShown?.listedPageFilenames !== undefined;
  const { data: listed } = useQuery(
    {
      ...placePagesReadOptions(listable),
      enabled: !live && presented && reachable && !listedWhileShown,
    },
    queryClient,
  );
  return listedWhileShown ? lastShown : (listed ?? lastShown);
}
