import type { PublicApiErrorClassification } from '@inkeep/openknowledge-core/public-api';

export type FederatedHostFailure =
  | 'refused'
  | 'unavailable'
  | 'rate-limited'
  | 'overloaded'
  | 'account-overloaded'
  | 'unreadable'
  | 'oversized'
  | 'failed';

type FederatedFacts<Classification> = Classification extends PublicApiErrorClassification
  ? Pick<Classification, 'kind' | 'source' | 'code' | 'status' | 'cause'> &
      (Classification extends { readonly source: 'api' }
        ? { readonly message?: string; readonly data?: unknown }
        : Classification extends { readonly source: 'client'; readonly kind: 'invalid-request' }
          ? { readonly message?: string; readonly data?: unknown }
          : unknown)
  : never;

export type FederatedApiFailureFacts = FederatedFacts<PublicApiErrorClassification>;

export type FederatedFailure = (
  | { readonly host: FederatedHostFailure; readonly api?: never; readonly unsent?: true }
  | { readonly api: FederatedApiFailureFacts; readonly host?: never; readonly unsent?: never }
) & { readonly retryAfterSeconds?: number };

const failures = new WeakMap<object, FederatedFailure>();

export function federatedFailure(failure: FederatedFailure, cause?: unknown): Error {
  const error = new Error('The federated call failed.', { cause });
  failures.set(error, failure);
  return error;
}

export function federatedFailureOf(error: unknown): FederatedFailure | undefined {
  return typeof error === 'object' && error !== null ? failures.get(error) : undefined;
}

export type RetryAdvice =
  | { readonly kind: 'lasting' }
  | { readonly kind: 'unscheduled' }
  | { readonly kind: 'after'; readonly seconds: number };

const retryAdvice = new WeakMap<object, RetryAdvice>();

export function withRetryAdvice<E>(error: E, advice: RetryAdvice | undefined): E {
  if (advice !== undefined && typeof error === 'object' && error !== null)
    retryAdvice.set(error, advice);
  return error;
}

export function retryAdviceOf(error: unknown): RetryAdvice | undefined {
  return typeof error === 'object' && error !== null ? retryAdvice.get(error) : undefined;
}

export function retryAfterAdvice(seconds: number | undefined): RetryAdvice | undefined {
  return seconds === undefined ? undefined : { kind: 'after', seconds };
}

export function retryWaitAdvice(
  waitMs: number | undefined,
): Extract<RetryAdvice, { kind: 'after' }> | undefined {
  if (waitMs === undefined || waitMs <= 0) return undefined;
  const seconds = Math.ceil(waitMs / 1000);
  return Number.isSafeInteger(seconds) ? { kind: 'after', seconds } : undefined;
}
