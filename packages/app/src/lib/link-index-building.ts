import {
  classifyPublicApiError,
  readLinkIndexUnavailable,
} from '@inkeep/openknowledge-core/public-api';

export function linkIndexBuildingWaitMs(error: unknown): number | undefined {
  const failure = classifyPublicApiError(error);
  const unavailable = failure.defined ? readLinkIndexUnavailable(failure.data) : undefined;
  return unavailable === undefined ? undefined : unavailable.retryAfterSeconds * 1000;
}

export function isLinkIndexBuilding(error: unknown): boolean {
  return linkIndexBuildingWaitMs(error) !== undefined;
}
