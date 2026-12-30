import type { AccountKey } from '@inkeep/openknowledge-core/names';
import {
  classifyPublicApiError,
  publicApiErrorReference,
  publicApiResponseIssueFields,
} from '@inkeep/openknowledge-core/public-api';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import type { DerivedViewChannel } from '@inkeep/openknowledge-core/schemas/cc1';
import {
  type DefaultError,
  type FetchStatus,
  type Mutation,
  MutationCache,
  type MutationFunctionContext,
  partialMatchKey,
  type Query,
  QueryCache,
  QueryClient,
  type QueryKey,
} from '@tanstack/react-query';
import { isCloudNetworkError } from '@/lib/cloud-network-error';
import { retryDelayMs } from '@/lib/connectivity-retry';
import { linkIndexBuildingWaitMs } from '@/lib/link-index-building';
import {
  pollWhileActive,
  type RefusableRead,
  resumePollingQueries,
  subscribeToPollingResume,
  waitsOutRefusal,
} from '@/lib/page-polling';
import { warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { refetchOnReturn } from '@/lib/return-refresh';
import { thisPageCloudServer } from '@/lib/storage-scope';
import type { DeviceBrainSettingsPlace } from './clients/device-brain-settings-client';
import type { DeviceSettingsPlace } from './clients/device-settings-client';
import type { PersonalSettingsPlace } from './clients/personal-settings-client';
import { accountRoot } from './query-roots';
import { namedWaitMs, retryTransientOnceWhileOnline, retryWaitMs } from './resource-error';

type OkMutationMeta = {
  readonly staleReads?: readonly QueryKey[];
  readonly failureReads?: (error: unknown) => readonly QueryKey[];
  readonly reportFailure?: (error: unknown) => void;
};

interface OkQueryMeta extends Record<string, unknown> {
  readonly deviceBrainSettingsPlace?: DeviceBrainSettingsPlace | null;
  readonly deviceSettingsPlace?: DeviceSettingsPlace | null;
  readonly personalSettingsPlace?: PersonalSettingsPlace | null;
  readonly diagnostic?: string;
  readonly channels?: readonly DerivedViewChannel[];
  readonly skillList?: SkillScope;
}

declare module '@tanstack/react-query' {
  interface Register {
    mutationMeta: OkMutationMeta;
    queryMeta: OkQueryMeta;
  }
}

function retryChannelRead(failureCount: number, error: DefaultError): boolean {
  return (
    linkIndexBuildingWaitMs(error) === undefined &&
    retryTransientOnceWhileOnline(failureCount, error)
  );
}

export const LOST_CONNECTION_POLL_MS = 5_000;
const REFUSED_READ_LONGEST_WAIT_MS = 60_000;
const REFUSED_READ_SPREAD = 1 + Math.random() / 2;

interface FailingRead {
  readonly state: {
    readonly error: Error | null;
    readonly errorUpdatedAt: number;
    readonly dataUpdatedAt: number;
    readonly fetchStatus: FetchStatus;
  };
}

interface RefusalsInARow {
  readonly latest: Error;
  readonly answeredAt: number;
  readonly count: number;
}

const refusalsInARow = new WeakMap<FailingRead, RefusalsInARow>();

function countRefusals(read: FailingRead, refusal: Error): number {
  const { dataUpdatedAt } = read.state;
  const earlier = refusalsInARow.get(read);
  if (earlier?.latest === refusal) return earlier.count;
  const count = earlier?.answeredAt === dataUpdatedAt ? earlier.count + 1 : 1;
  refusalsInARow.set(read, { latest: refusal, answeredAt: dataUpdatedAt, count });
  return count;
}

export const readFailedAgain = pollWhileActive((read: FailingRead) => {
  const { error, errorUpdatedAt, fetchStatus } = read.state;
  if (error === null) return false;
  const buildingWaitMs = linkIndexBuildingWaitMs(error);
  const named = buildingWaitMs === undefined ? namedWaitMs(error, errorUpdatedAt) : undefined;
  if (named === undefined) {
    refusalsInARow.delete(read);
    return buildingWaitMs ?? (isCloudNetworkError(error) ? LOST_CONNECTION_POLL_MS : false);
  }
  const refusals = countRefusals(read, error);
  if (named > REFUSED_READ_LONGEST_WAIT_MS) return false;
  const wait = retryDelayMs(refusals - 1, named) * REFUSED_READ_SPREAD;
  const left = errorUpdatedAt + wait - Date.now();
  if (left > 0) return left;
  return fetchStatus === 'idle' ? 1 : wait;
});

export function refetchOnReturnUnlessRefused(
  query: RefusableRead & Parameters<typeof refetchOnReturn>[0],
): boolean {
  return !waitsOutRefusal(query) && refetchOnReturn(query);
}

export function channelReadPolicy(
  channels: readonly DerivedViewChannel[],
  meta: Pick<OkQueryMeta, 'diagnostic'> = {},
) {
  return {
    meta: { ...meta, channels },
    refetchOnWindowFocus: refetchOnReturn,
    retry: retryChannelRead,
  };
}

function coveredByAnother(
  queryKeys: readonly QueryKey[],
  queryKey: QueryKey,
  index: number,
): boolean {
  return queryKeys.some(
    (other, otherIndex) =>
      otherIndex !== index &&
      partialMatchKey(queryKey, other) &&
      (otherIndex < index || !partialMatchKey(other, queryKey)),
  );
}

export function refreshReads(client: QueryClient, queryKeys: readonly QueryKey[]): void {
  for (const [index, queryKey] of queryKeys.entries()) {
    if (coveredByAnother(queryKeys, queryKey, index)) continue;
    void client.cancelQueries({ queryKey }).then(() => client.invalidateQueries({ queryKey }));
  }
}

function settleFailedWrite(error: unknown, { client, meta }: MutationFunctionContext): void {
  refreshReads(client, meta?.failureReads?.(error) ?? []);
  meta?.reportFailure?.(error);
}

interface RecordedQueryFailure {
  readonly errorUpdatedAt: number;
  readonly error: unknown;
}

const recordedQueryFailures = new WeakMap<Query<unknown, unknown>, RecordedQueryFailure>();

export function queryFailureAt(
  client: QueryClient,
  queryKey: QueryKey,
  errorUpdatedAt: number,
): unknown {
  const query = client.getQueryCache().find<unknown, unknown>({ queryKey, exact: true });
  const recorded = query === undefined ? undefined : recordedQueryFailures.get(query);
  return recorded?.errorUpdatedAt === errorUpdatedAt ? recorded.error : undefined;
}

export function heldReadFailure(
  read: {
    readonly error: Error | null;
    readonly isPending: boolean;
    readonly errorUpdatedAt: number;
  },
  queryKey: QueryKey,
): unknown {
  if (read.error !== null || !read.isPending) return read.error ?? undefined;
  return queryFailureAt(queryClient, queryKey, read.errorUpdatedAt);
}

function failedAnew(
  query: Query<unknown, unknown>,
  previous: RecordedQueryFailure,
  error: unknown,
): boolean {
  return (
    query.state.dataUpdatedAt > previous.errorUpdatedAt || String(previous.error) !== String(error)
  );
}

function operationName(queryKey: QueryKey): string {
  const operation = queryKey.find((part) => Array.isArray(part));
  return operation === undefined ? String(queryKey[1]) : operation.join('.');
}

function reportReadFailure({ meta, queryKey }: Query<unknown, unknown>, error: unknown): void {
  const { kind, status, code } = classifyPublicApiError(error);
  if (kind === 'malformed-response')
    warnUnreadablePublicApiResponse(
      'reads',
      operationName(queryKey),
      status ?? null,
      publicApiResponseIssueFields(error),
    );
  if (typeof meta?.diagnostic === 'string' && linkIndexBuildingWaitMs(error) === undefined) {
    const answer = [status, code, publicApiErrorReference(error)].filter(
      (fact) => fact !== undefined,
    );
    console.warn([`[${meta.diagnostic}] read failed`, ...answer].join(' '), error);
  }
}

export type ServerReadOrder = number & { readonly __brand: 'ServerReadOrder' };

// precedent #project-scope-as-one-unit app-wide: a running count of server reads landed in any query, compared only with itself and never read as data.
let landedServerReads = 0;
const serverReadLandings = new WeakMap<Query<unknown, unknown>, ServerReadOrder>();
const mutationSettlements = new WeakMap<object, ServerReadOrder>();

export function serverReadsLanded(): ServerReadOrder {
  return landedServerReads as ServerReadOrder;
}

export function serverReadLandedOrder(query: Query<unknown, unknown>): ServerReadOrder | undefined {
  return serverReadLandings.get(query);
}

export function mutationSettledOrder<TError>(
  mutation: Mutation<unknown, TError, unknown, unknown>,
): ServerReadOrder | undefined {
  return mutationSettlements.get(mutation);
}

export function readLandedSince(
  landed: ServerReadOrder | undefined,
  settled: ServerReadOrder,
): boolean {
  return landed !== undefined && landed > settled;
}

function followServerReads(cache: QueryCache): QueryCache {
  cache.subscribe((event) => {
    if (event.type !== 'updated' || event.action.type !== 'success' || event.action.manual) return;
    landedServerReads += 1;
    serverReadLandings.set(event.query, serverReadsLanded());
  });
  return cache;
}

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        networkMode: 'offlineFirst',
        retry: retryTransientOnceWhileOnline,
        retryDelay: retryWaitMs,
        staleTime: 10_000,
      },
      mutations: { networkMode: 'offlineFirst' },
    },
    queryCache: followServerReads(
      new QueryCache({
        onError: (error, query) => {
          const previous = recordedQueryFailures.get(query);
          recordedQueryFailures.set(query, { errorUpdatedAt: query.state.errorUpdatedAt, error });
          if (previous === undefined || failedAnew(query, previous, error))
            reportReadFailure(query, error);
        },
      }),
    ),
    mutationCache: new MutationCache({
      onSuccess: (_data, _variables, _onMutateResult, mutation, { client, meta }) => {
        mutationSettlements.set(mutation, serverReadsLanded());
        refreshReads(client, meta?.staleReads ?? []);
      },
      onError: (error, _variables, _onMutateResult, mutation, context) => {
        mutationSettlements.set(mutation, serverReadsLanded());
        settleFailedWrite(error, context);
      },
    }),
  });
}

export const queryClient = createQueryClient();

queryClient.mount();
if (typeof document !== 'undefined')
  subscribeToPollingResume(() => resumePollingQueries(queryClient));

function isFirstRead({ state }: Query): boolean {
  return (
    state.fetchStatus === 'fetching' &&
    state.data === undefined &&
    state.errorUpdateCount + state.fetchFailureCount === 0
  );
}

const overtakenFirstReads = new WeakSet<Query>();

function readAgainOnceSettled(query: Query): void {
  if (overtakenFirstReads.has(query)) return;
  overtakenFirstReads.add(query);
  const readAgain = () => {
    overtakenFirstReads.delete(query);
    void queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true });
  };
  void query.promise?.then(readAgain, readAgain);
}

export function refreshChannelReads(
  channels: readonly DerivedViewChannel[],
  runningReads: 'repeat' | 'keep' = 'repeat',
): void {
  const announced = {
    predicate: (query: Query) =>
      query.meta?.channels?.some((channel) => channels.includes(channel)) === true,
  };
  if (runningReads === 'keep') {
    void queryClient.invalidateQueries(announced);
    return;
  }
  const reads = queryClient.getQueryCache().findAll(announced);
  for (const read of reads) if (isFirstRead(read)) readAgainOnceSettled(read);
  const answered = new Set(reads.filter((read) => !isFirstRead(read)));
  const filters = { predicate: (query: Query) => answered.has(query) };
  void queryClient.cancelQueries(filters).then(() => queryClient.invalidateQueries(filters));
}

export function queryReadInFlight<T>(queryKey: QueryKey): Promise<T> | undefined {
  const query = queryClient.getQueryCache().find<T>({ queryKey, exact: true });
  return query?.state.fetchStatus === 'fetching' ? query.promise : undefined;
}

export function accountQueryPrefix(accountId: string): AccountKey {
  return accountRoot({ server: thisPageCloudServer(), accountId });
}
