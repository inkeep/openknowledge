import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { queryOptions } from '@tanstack/react-query';
import { callBrainApi, connectBrainApi } from '@/lib/brain-api-support';
import { silenceMeansOffline } from '@/lib/cloud-network-error';
import { nextPageQuery, readEveryPage } from '@/lib/list-pages';
import { type RefusableRead, waitsOutRefusal } from '@/lib/page-polling';
import { publicApiCall } from '@/lib/public-api-failure';
import { type BrainReadScope, brainReadKey } from './brain-read-scope';
import { readFailedAgain } from './query-client';
import { rereadWhenListChanged } from './reread-changed-list';

const LOOK_UP_DOCUMENT = publicApiCall((api) => api.brains.documents.lookup);
const LIST_HEADINGS = publicApiCall((api) => api.brains.documents.headings.list);

async function readPageHeadings(documentPath: string, signal: AbortSignal) {
  const path = storedDocumentPath(documentPath);
  const { id: documentId } = await callBrainApi(
    LOOK_UP_DOCUMENT,
    await connectBrainApi('except-outputs'),
    (lookup, brainId) => lookup({ brainId, path }, { signal }),
  );
  const brain = await connectBrainApi('full');
  return rereadWhenListChanged(() =>
    readEveryPage((cursor) =>
      callBrainApi(LIST_HEADINGS, brain, (list, brainId) =>
        list({ brainId, documentId, ...nextPageQuery(cursor) }, { signal }),
      ),
    ),
  );
}

export function pageHeadingsReadOptions(scope: BrainReadScope, documentPath: string) {
  return queryOptions({
    queryKey: brainReadKey(scope, ['brains', 'documents', 'headings', 'list'], {
      brainId: scope.brainId,
      path: documentPath,
    }),
    queryFn: ({ signal }) => readPageHeadings(documentPath, signal).catch(silenceMeansOffline),
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: (query: RefusableRead) => !waitsOutRefusal(query),
    refetchInterval: readFailedAgain,
    meta: { diagnostic: 'page-headings' },
  });
}
