import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { cloudUnavailableOfflineCopy, isCloudBrain } from './cloud-connection-copy';
import { isNetworkFailure } from './connectivity-retry';
import { ResourceError } from './data/resource-error';

function requestFailure(error: unknown): unknown {
  return error instanceof ResourceError && error.source === 'transport' ? error.cause : error;
}

export function isCloudNetworkError(error: unknown): boolean {
  if (!isCloudBrain()) return false;
  if (error === cloudUnavailableOfflineCopy()) return true;
  const failure = requestFailure(error);
  return (
    isNetworkFailure(failure) &&
    failure instanceof Error &&
    /^(Failed to fetch|Load failed|fetch failed|Network request failed|NetworkError when attempting to fetch resource\.?)(?: \(\S+\))?$/i.test(
      failure.message,
    )
  );
}

function carriesTechnicalMessage(error: unknown): boolean {
  if (error instanceof ResourceError) return error.source !== 'api' && error.source !== 'client';
  const { source } = classifyPublicApiError(error);
  return source === 'response' || source === 'gateway';
}

export function cloudLoadErrorMessage(error: unknown, fallback: string): string {
  if (isCloudNetworkError(error)) return cloudUnavailableOfflineCopy();
  if (carriesTechnicalMessage(error)) return fallback;
  return error instanceof Error ? error.message : fallback;
}
