import { accountKey } from '@inkeep/openknowledge-core/names';
import {
  compareNamespaceBytes,
  namespaceNaturalKey,
  namespaceUnicodeKey,
} from '@inkeep/openknowledge-core/namespace/order';
import {
  classifyPublicApiError,
  FILE_LIST_MAX_LIMIT,
  isListingCursorRefused,
  isPublicApiScopeEnded,
  publicApiResponseIssueFields,
} from '@inkeep/openknowledge-core/public-api';
import type {
  DocumentListEntry,
  FileEntry,
  FileReference,
} from '@inkeep/openknowledge-core/schemas/api';
import type { BrainRequestScope } from '@/lib/public-api-client';
import {
  type BrainApiConnection,
  BrainApiUnavailableError,
  callBrainApi,
  connectBrainApi,
} from './brain-api-support';
import { brainDirectoryScope } from './brain-directory-scope';
import { ResourceError } from './data/resource-error';
import { listedEntriesOf } from './listed-entry';
import {
  publicApiCall,
  warnUnlabelledPublicApiFailure,
  warnUnreadablePublicApiResponse,
} from './public-api-failure';

export interface BrainListingQuery {
  readonly path?: string;
  readonly recursive?: boolean;
}

export interface BrainListing {
  readonly entries: readonly DocumentListEntry[];
  readonly etag?: string;
  readonly changeToken?: string;
}

const DRIFT_ATTEMPTS = 3;

const REMEMBERED_LISTINGS = 16;

const listFiles = publicApiCall((api) => api.brains.files.list);

const remembered = new Map<string, BrainListing>();

function isRevalidated({ etag, changeToken }: BrainListing): boolean {
  return etag !== undefined || changeToken !== undefined;
}

function remember(key: string, listing: BrainListing): BrainListing {
  remembered.delete(key);
  if (!isRevalidated(listing)) return listing;
  remembered.set(key, listing);
  for (const oldest of remembered.keys()) {
    if (remembered.size <= REMEMBERED_LISTINGS) break;
    remembered.delete(oldest);
  }
  return listing;
}

function entryKey({ docId, assetId, folderId, kind, path }: DocumentListEntry): string {
  return docId ?? assetId ?? folderId ?? `${kind}:${path}`;
}

function isListedEveryTime(entry: DocumentListEntry): boolean {
  return entry.kind === 'symlink' || (entry.kind === 'asset' && entry.assetId === undefined);
}

type OrderKey = readonly [natural: Uint8Array, name: Uint8Array, path: Uint8Array];

function orderKey({ path }: DocumentListEntry): OrderKey {
  const name = path.slice(path.lastIndexOf('/') + 1);
  return [namespaceNaturalKey(name), namespaceUnicodeKey(name), namespaceUnicodeKey(path)];
}

function compareOrder(left: OrderKey, right: OrderKey): number {
  return (
    compareNamespaceBytes(left[0], right[0]) ||
    compareNamespaceBytes(left[1], right[1]) ||
    compareNamespaceBytes(left[2], right[2])
  );
}

function placeOf(entries: readonly DocumentListEntry[], key: OrderKey): number {
  let from = 0;
  let to = entries.length;
  while (from < to) {
    const middle = (from + to) >> 1;
    if (compareOrder(orderKey(entries[middle]), key) <= 0) from = middle + 1;
    else to = middle;
  }
  return from;
}

function placedByName(
  entries: readonly DocumentListEntry[],
  arriving: readonly DocumentListEntry[],
): DocumentListEntry[] {
  const places = arriving
    .map((entry) => ({ entry, key: orderKey(entry) }))
    .sort((left, right) => compareOrder(left.key, right.key))
    .map(({ entry, key }) => ({ entry, at: placeOf(entries, key) }));
  const placed: DocumentListEntry[] = [];
  let next = 0;
  for (const { entry, at } of places) {
    for (; next < at; next += 1) placed.push(entries[next]);
    placed.push(entry);
  }
  for (; next < entries.length; next += 1) placed.push(entries[next]);
  return placed;
}

function referenceKey(reference: FileReference): string | undefined {
  switch (reference.kind) {
    case 'document':
      return reference.documentId;
    case 'asset':
      return reference.assetId;
    case 'folder':
      return reference.folderId;
    default:
      return undefined;
  }
}

function withChanges(
  known: BrainListing,
  changed: readonly DocumentListEntry[],
  removed: readonly FileReference[],
  changeToken: string | undefined,
): BrainListing {
  const { entries } = known;
  if (changed.length === 0 && removed.length === 0 && !entries.some(isListedEveryTime))
    return known;
  const arriving = new Map(changed.map((entry) => [entryKey(entry), entry]));
  const gone = new Set(removed.map(referenceKey));
  const kept = entries.flatMap((entry) => {
    const key = entryKey(entry);
    const current = arriving.get(key);
    if (current?.path === entry.path) {
      arriving.delete(key);
      return [current];
    }
    return current !== undefined || gone.has(key) || isListedEveryTime(entry) ? [] : [entry];
  });
  return {
    entries: placedByName(kept, [...arriving.values()]),
    ...(changeToken === undefined ? {} : { changeToken }),
  };
}

async function savedListing(
  readSaved: (() => Promise<BrainListing | null>) | undefined,
): Promise<BrainListing | undefined> {
  const saved = readSaved === undefined ? null : await readSaved();
  return saved !== null && isRevalidated(saved) ? saved : undefined;
}

function isChangeTokenRefused(error: unknown): boolean {
  const { source, status } = classifyPublicApiError(error);
  return isListingCursorRefused(error) || (source === 'api' && status === 400);
}

function withoutChangeToken({ entries, etag }: BrainListing): BrainListing {
  return { entries, ...(etag === undefined ? {} : { etag }) };
}

function listingFailure(error: unknown): ResourceError {
  if (error instanceof BrainApiUnavailableError)
    return new ResourceError(
      error.message,
      { status: null, source: error.reason === 'no-client' ? 'transport' : 'client' },
      { cause: error },
    );
  const classification = classifyPublicApiError(error);
  const { kind, source, status } = classification;
  if (kind === 'malformed-response')
    warnUnreadablePublicApiResponse(
      'project-listing',
      listFiles.procedure,
      status ?? null,
      publicApiResponseIssueFields(error),
    );
  warnUnlabelledPublicApiFailure('project-listing', listFiles.procedure, classification, error);
  return new ResourceError(
    error instanceof Error ? error.message : String(error),
    { status: status ?? null, source },
    { cause: error },
  );
}

function listingScope(scope: BrainRequestScope | undefined) {
  const brain = scope?.brain;
  if (brain?.kind === 'cloud') {
    const { account, brainId } = brain.brain;
    return [accountKey(account), brainId];
  }
  return [brainDirectoryScope(), brain?.kind === 'lone-file' ? brain.path : brain?.brain.brainId];
}

export interface BrainListingSource {
  readonly identity: readonly (string | null | undefined)[];
  readonly connect: () => Promise<BrainApiConnection>;
}

export function listBrainEntries(
  query: BrainListingQuery,
  signal?: AbortSignal,
  scope?: BrainRequestScope,
  readSaved?: () => Promise<BrainListing | null>,
): Promise<BrainListing> {
  return listEntriesFrom(
    {
      identity: listingScope(scope),
      connect: () => connectBrainApi('except-outputs', scope === undefined ? {} : { scope }),
    },
    query,
    signal,
    readSaved,
  );
}

export async function listEntriesFrom(
  source: BrainListingSource,
  query: BrainListingQuery,
  signal?: AbortSignal,
  readSaved?: () => Promise<BrainListing | null>,
): Promise<BrainListing> {
  const path = query.path ?? '';
  const recursive = query.recursive ?? true;
  const key = JSON.stringify([source.identity, path, recursive]);
  let known = remembered.get(key) ?? (await savedListing(readSaved));
  try {
    const connection = await source.connect();
    return await callBrainApi(listFiles, connection, async (list, brainId) => {
      let isAskedAgain = false;
      const attempts = DRIFT_ATTEMPTS + (known?.changeToken === undefined ? 0 : 1);
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const items: FileEntry[] = [];
        let etag: string | undefined;
        let changeToken: string | undefined;
        let cursor: string | undefined;
        let drifted = false;
        do {
          let answer: Awaited<ReturnType<typeof list>>;
          try {
            answer = await list(
              {
                params: { brainId },
                query: {
                  recursive,
                  limit: FILE_LIST_MAX_LIMIT,
                  ...(path === '' ? {} : { folderPath: path }),
                  ...(cursor === undefined ? {} : { cursor }),
                  ...(cursor !== undefined || known?.changeToken === undefined
                    ? {}
                    : { changeToken: known.changeToken }),
                },
                headers:
                  cursor === undefined && known?.etag !== undefined
                    ? { 'if-none-match': known.etag }
                    : {},
              },
              signal === undefined ? {} : { signal },
            );
          } catch (error) {
            if (cursor === undefined) {
              if (known?.changeToken === undefined || !isChangeTokenRefused(error)) throw error;
              known = withoutChangeToken(known);
            } else if (!isListingCursorRefused(error)) throw error;
            drifted = true;
            break;
          }
          if (answer.status === 304) {
            if (known === undefined)
              throw new Error('The listing answered 304 to a request that named no ETag');
            return remember(key, known);
          }
          if (cursor === undefined) {
            etag = answer.headers.etag;
            changeToken = answer.body.changeToken;
            const { changes } = answer.body;
            if (known !== undefined && changes !== undefined) {
              const updated = withChanges(
                known,
                listedEntriesOf(answer.body.items),
                changes.removed,
                changeToken,
              );
              remember(key, changeToken === undefined ? updated : { ...updated, changeToken });
              return updated;
            }
            if (known !== undefined && etag !== undefined && etag === known.etag)
              return remember(key, known);
            const isFirstOfMany = answer.body.nextCursor !== null;
            if (known?.changeToken !== undefined && isFirstOfMany && !isAskedAgain) {
              isAskedAgain = true;
              drifted = true;
              break;
            }
          }
          items.push(...answer.body.items);
          cursor = answer.body.nextCursor ?? undefined;
        } while (cursor !== undefined);
        if (drifted) continue;
        return remember(key, {
          entries: listedEntriesOf(items),
          ...(etag === undefined ? {} : { etag }),
          ...(changeToken === undefined ? {} : { changeToken }),
        });
      }
      throw new ResourceError('The project listing kept changing while it was read.', {
        status: null,
        source: 'transport',
      });
    });
  } catch (error) {
    if (signal?.aborted === true || error instanceof ResourceError || isPublicApiScopeEnded(error))
      throw error;
    throw listingFailure(error);
  }
}

export function __resetBrainListingForTests(): void {
  remembered.clear();
}
