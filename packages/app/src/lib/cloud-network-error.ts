import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { cloudUnavailableOfflineCopy, isCloudBrain } from './cloud-connection-copy';
import { isNetworkFailure } from './connectivity-retry';
import { ResourceError } from './data/resource-error';
import { serverUnavailableGuidance } from './public-api-guidance';
import { isThisComputerFailure } from './this-computer-failure';

function requestFailure(error: unknown): unknown {
  return error instanceof ResourceError && error.source === 'transport' ? error.cause : error;
}

export function isLostConnection(error: unknown): boolean {
  const failure = requestFailure(error);
  return (
    isNetworkFailure(failure) &&
    failure instanceof Error &&
    /^(Failed to fetch|Load failed|fetch failed|Network request failed|NetworkError when attempting to fetch resource\.?)(?: \(\S+\))?$/i.test(
      failure.message,
    )
  );
}

export function isCloudNetworkError(error: unknown): boolean {
  if (!isCloudBrain()) return false;
  return (
    error === cloudUnavailableOfflineCopy() ||
    error === serverUnavailableGuidance() ||
    isLostConnection(error)
  );
}

export function isCloudOutOfReach(error: unknown): boolean {
  return (
    isCloudNetworkError(error) &&
    error !== serverUnavailableGuidance() &&
    !isThisComputerFailure(requestFailure(error))
  );
}

function carriesTechnicalMessage(error: unknown): boolean {
  if (error instanceof ResourceError) return error.source !== 'api' && error.source !== 'client';
  const { source } = classifyPublicApiError(error);
  return source === 'response' || source === 'gateway';
}

export function cloudLoadErrorMessage(error: unknown, fallback: string): string {
  if (isCloudOutOfReach(error)) return cloudUnavailableOfflineCopy();
  if (carriesTechnicalMessage(error)) return fallback;
  if (isLostConnection(error)) return serverUnavailableGuidance();
  return error instanceof Error ? error.message : fallback;
}
