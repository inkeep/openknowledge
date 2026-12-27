import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import {
  cloudActionOfflineCopy,
  cloudUnavailableOfflineCopy,
  isCloudBrain,
} from './cloud-connection-copy';
import { isNetworkFailure } from './connectivity-retry';
import { ResourceError } from './data/resource-error';
import { serverUnavailableGuidance } from './public-api-guidance';
import { isThisComputerFailure } from './this-computer-failure';

function requestFailure(error: unknown): unknown {
  return error instanceof ResourceError && error.source === 'transport' ? error.cause : error;
}

class CloudGaveNoAnswerError extends Error {
  override name = 'CloudGaveNoAnswerError';
}

function clientGaveUpWaiting(failure: unknown): failure is Error {
  return (
    failure instanceof Error &&
    failure.name === 'TimeoutError' &&
    /^Request timed out after \d+ms$/.test(failure.message)
  );
}

export function silenceMeansOffline(error: unknown): never {
  if (!isCloudBrain() || !clientGaveUpWaiting(error)) throw error;
  throw new CloudGaveNoAnswerError(error.message, { cause: error });
}

function connectionLost(failure: unknown): boolean {
  if (failure instanceof CloudGaveNoAnswerError) return true;
  return (
    isNetworkFailure(failure) &&
    failure instanceof Error &&
    /^(Failed to fetch|Load failed|fetch failed|Network request failed|NetworkError when attempting to fetch resource\.?)(?: \(\S+\))?$/i.test(
      failure.message,
    )
  );
}

export function isLostConnection(error: unknown): boolean {
  const failure = requestFailure(error);
  return connectionLost(failure) || clientGaveUpWaiting(failure);
}

export function isCloudNetworkError(error: unknown): boolean {
  if (!isCloudBrain()) return false;
  return (
    error === cloudUnavailableOfflineCopy() ||
    error === serverUnavailableGuidance() ||
    connectionLost(requestFailure(error))
  );
}

export function isCloudOutOfReach(error: unknown): boolean {
  return (
    isCloudBrain() &&
    (error === cloudUnavailableOfflineCopy() || isLostConnection(error)) &&
    !isThisComputerFailure(requestFailure(error))
  );
}

function carriesTechnicalMessage(error: unknown): boolean {
  if (error instanceof ResourceError) return error.source !== 'api' && error.source !== 'client';
  const { source } = classifyPublicApiError(error);
  return source === 'response' || source === 'gateway';
}

export function cloudLoadErrorMessage(error: unknown, fallback: string): string {
  if (isCloudOutOfReach(error))
    return isCloudNetworkError(error) ? cloudUnavailableOfflineCopy() : cloudActionOfflineCopy();
  if (carriesTechnicalMessage(error)) return fallback;
  if (isLostConnection(error)) return serverUnavailableGuidance();
  return error instanceof Error ? error.message : fallback;
}
