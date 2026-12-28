import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';

type DeleteTarget = { kind: 'file'; id: string; path: string } | { kind: 'folder'; path: string };
type DeleteListener = (target: DeleteTarget, request: Promise<unknown>) => void;

const listeners = new Set<DeleteListener>();

export function subscribeToLocalDeletes(listener: DeleteListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function trackLocalDelete<T>(target: DeleteTarget, request: Promise<T>): Promise<T> {
  for (const listener of listeners) listener(target, request);
  return request;
}

export function deleteDocumentById(
  api: PublicApiClient['brains'],
  brainId: string,
  item: { id: string; path: string },
  query: { permanent?: boolean },
  options?: { readonly signal?: AbortSignal },
) {
  const params = { brainId, documentId: item.id };
  return trackLocalDelete(
    { kind: 'file', id: item.id, path: item.path },
    api.documents.delete({ params, query }, options),
  );
}
