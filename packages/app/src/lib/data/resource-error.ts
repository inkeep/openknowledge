import {
  classifyPublicApiError,
  type PublicApiErrorSource,
  publicApiRefusalRetryAfterMs,
} from '@inkeep/openknowledge-core/public-api';
import { type DefaultError, onlineManager } from '@tanstack/react-query';

const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);

export function isTransientFailure(failure: {
  readonly status: number | null;
  readonly source: PublicApiErrorSource;
}): boolean {
  return failure.status === null
    ? failure.source === 'transport'
    : TRANSIENT_STATUSES.has(failure.status);
}

const RETRY_WAIT_MS = 1_000;
const RETRY_WAIT_LIMIT_MS = 5_000;

export function namedWaitMs(error: unknown, since = Date.now()): number | undefined {
  const refusal = error instanceof ResourceError ? error.cause : error;
  return publicApiRefusalRetryAfterMs(refusal, since);
}

export function retryWaitMs(_failureCount: number, error: DefaultError): number {
  return namedWaitMs(error) ?? RETRY_WAIT_MS;
}

export function retryTransientOnceWhileOnline(failureCount: number, error: DefaultError): boolean {
  if (failureCount >= 1 || !onlineManager.isOnline()) return false;
  if (retryWaitMs(failureCount, error) > RETRY_WAIT_LIMIT_MS) return false;
  const { status, source } = error instanceof ResourceError ? error : classifyPublicApiError(error);
  return status !== 429 && isTransientFailure({ status: status ?? null, source });
}

export class ResourceError extends Error {
  readonly status: number | null;
  readonly source: PublicApiErrorSource;
  readonly transient: boolean;

  constructor(
    message: string,
    failure: {
      readonly status: number | null;
      readonly source: PublicApiErrorSource;
    },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ResourceError';
    this.status = failure.status;
    this.source = failure.source;
    this.transient = isTransientFailure(failure);
  }
}
