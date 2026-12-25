import {
  type BrainServer,
  type BrainServerStatus,
  classifyPublicApiError,
  type PublicApiErrorClassification,
} from '@inkeep/openknowledge-core/public-api';
import { queryOptions } from '@tanstack/react-query';
import { readShownBrainServer, readShownBrainServerStatus } from './brain-server-facts';
import { type BrainReadScope, brainReadKey, pageBrainReadScope } from './data/brain-read-scope';
import { queryClient } from './data/query-client';

const STATUS_TIMEOUT_MS = 5_000;
const OPENING_READ_REUSE_MS = 5_000;

interface ServerInfoProblem {
  readonly event: 'ok-server-info-unavailable';
  readonly reason:
    | 'http'
    | Exclude<PublicApiErrorClassification, { readonly source: 'api' }>['kind'];
  readonly status: number | null;
}

export type ServerRead<Answer> =
  | { readonly outcome: 'answered'; readonly answer: Answer }
  | { readonly outcome: 'stopped' }
  | { readonly outcome: 'unavailable' | 'rejected'; readonly problem: ServerInfoProblem };

export function statusMayClearByWaiting(status: number): boolean {
  return status >= 500 || status === 408 || status === 429;
}

export async function settleServerRead<Answer>(
  read: () => Promise<Answer>,
  signal?: AbortSignal,
): Promise<ServerRead<Answer>> {
  try {
    const answer = await read();
    return signal?.aborted ? { outcome: 'stopped' } : { outcome: 'answered', answer };
  } catch (error) {
    if (signal?.aborted) return { outcome: 'stopped' };
    const event = 'ok-server-info-unavailable';
    const failure = classifyPublicApiError(error);
    if (failure.source === 'api')
      return {
        outcome: statusMayClearByWaiting(failure.status) ? 'unavailable' : 'rejected',
        problem: { event, reason: 'http', status: failure.status },
      };
    return {
      outcome: 'unavailable',
      problem: {
        event,
        reason: failure.kind,
        status: null,
      },
    };
  }
}

export function readServerStatus(signal?: AbortSignal): Promise<ServerRead<BrainServerStatus>> {
  return settleServerRead(
    () =>
      readShownBrainServerStatus(
        AbortSignal.any([AbortSignal.timeout(STATUS_TIMEOUT_MS), ...(signal ? [signal] : [])]),
      ),
    signal,
  );
}

export function brainServerReadOptions(scope: BrainReadScope) {
  return queryOptions({
    queryKey: brainReadKey(scope, ['brains', 'server', 'get'], { brainId: scope.brainId }),
    queryFn: ({ signal }) => readShownBrainServer(signal),
    staleTime: OPENING_READ_REUSE_MS,
    retry: false,
  });
}

export function brainServerStatusReadOptions(scope: BrainReadScope) {
  return queryOptions({
    queryKey: brainReadKey(scope, ['brains', 'server', 'status', 'get'], {
      brainId: scope.brainId,
    }),
    queryFn: () => readShownBrainServerStatus(AbortSignal.timeout(STATUS_TIMEOUT_MS)),
    staleTime: OPENING_READ_REUSE_MS,
    retry: false,
  });
}

export function readOpeningServer(): Promise<BrainServer> {
  return queryClient.query(brainServerReadOptions(pageBrainReadScope()));
}

export function keepOpeningServer(facts: BrainServer): void {
  queryClient.setQueryData(brainServerReadOptions(pageBrainReadScope()).queryKey, facts);
}

export function readOpeningServerStatus(): Promise<ServerRead<BrainServerStatus>> {
  const options = brainServerStatusReadOptions(pageBrainReadScope());
  return settleServerRead(() => queryClient.query(options));
}

export async function takeOpeningServer(): Promise<ServerRead<BrainServer>> {
  const options = brainServerReadOptions(pageBrainReadScope());
  const read = await settleServerRead(() => queryClient.query(options));
  queryClient.removeQueries({ queryKey: options.queryKey, exact: true });
  return read;
}

export async function takeOpeningServerStatus(): Promise<ServerRead<BrainServerStatus>> {
  const options = brainServerStatusReadOptions(pageBrainReadScope());
  const read = await settleServerRead(() => queryClient.query(options));
  queryClient.removeQueries({ queryKey: options.queryKey, exact: true });
  return read;
}
