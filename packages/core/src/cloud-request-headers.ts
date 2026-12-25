import { CLIENT_VERSION_HEADER, CONNECTION_TYPE_HEADER } from './client-version.ts';
import { ASSET_DELIVERY_HEADER } from './constants/asset-links.ts';

export const CLOUD_REQUEST_HEADER = {
  assetSha256: 'openknowledge-sha256',
  expectedPrincipalId: 'openknowledge-expected-principal-id',
  idempotencyKey: 'idempotency-key',
  appVersion: 'openknowledge-cloud-app-version',
} as const;

export const CLOUD_RESPONSE_HEADER = {
  authError: 'openknowledge-auth-error',
  minAppVersion: 'openknowledge-min-app-version',
} as const;

export const EARLIER_APP_VERSION_FLOOR_HEADER = {
  appVersion: 'x-ok-cloud-app-version',
  runtime: 'x-ok-client-runtime',
  minAppVersion: 'x-ok-min-app-version',
} as const;

export function declaredCloudAppVersion(
  read: (name: string) => string | null | undefined,
): string | undefined {
  return (
    read(CLOUD_REQUEST_HEADER.appVersion) ??
    read(EARLIER_APP_VERSION_FLOOR_HEADER.appVersion) ??
    undefined
  );
}

export const CLOUD_AUTH_ERROR = {
  principalMismatch: 'principal_mismatch',
  accountDeactivated: 'account_deactivated',
} as const;

export const CLOUD_AUTHORIZATION_ERROR_PARAMETER = 'ok_auth_error';

export const CLOUD_BRAIN_NOT_FOUND_TEXT = 'Brain not found.';

export const CLOUD_COLLABORATION_REFUSED_EVENT = 'openknowledge:cloud-collaboration-refused';

export interface CloudCollaborationRefusedDetail {
  tabId: string;
}

export const CLOUD_COLLABORATION_CONNECTION_EVENT = 'openknowledge:cloud-collaboration-connection';

export type CloudCollaborationConnectionDetail =
  | { traceId: string; phase: 'open' }
  | { traceId: string; phase: 'close'; code?: number };

export const CLOUD_COMMENTS_TRACE_EVENT = 'openknowledge:cloud-comments-trace';

export interface CloudCommentsTraceDetail {
  traceId: string;
}

export const CLOUD_SEARCH_OPEN_EVENT = 'openknowledge:cloud-search-open';

export const CLOUD_SEARCH_SURFACES = ['command-palette', 'files'] as const;

export interface CloudSearchOpenDetail {
  surface: (typeof CLOUD_SEARCH_SURFACES)[number];
}

export {
  CLOUD_REPORT_OPEN_EVENT,
  CLOUD_REPORT_READY_ATTRIBUTE,
  CLOUD_REPORT_READY_EVENT,
  requestCloudReport,
} from './cloud-report-events.ts';

export const COLLABORATION_CLOSE_REASON = {
  authenticationRefresh: 'Reconnect to refresh authentication',
  authorizationChanged: 'Project authorization changed',
  accessUnavailable: 'Project access unavailable',
} as const;

export const COLLABORATION_REJECTION = {
  permissionDenied: 'permission-denied',
  temporarilyUnavailable: 'temporarily-unavailable',
  residentLimit: 'resident-limit',
  documentOpenFailed: 'document-open-failed',
  documentOpenTooLarge: 'document-open-too-large',
  documentNotText: 'document-not-text',
  editAccessRequired: 'edit-access-required',
  projectOpenFailed: 'project-open-failed',
} as const;

const RETRIED_REFUSALS: ReadonlySet<string> = new Set([
  COLLABORATION_REJECTION.temporarilyUnavailable,
  COLLABORATION_REJECTION.residentLimit,
]);

export function isRetriedRefusal(reason: string): boolean {
  return RETRIED_REFUSALS.has(reason);
}

export function isReopenedAfterClose(reason: string): boolean {
  return reason !== '' && reason !== COLLABORATION_REJECTION.residentLimit;
}

export const CLOUD_RENDERER_REQUEST_HEADERS: readonly string[] = Object.freeze([
  'Content-Type',
  'Authorization',
  'If-Match',
  'If-None-Match',
  'Idempotency-Key',
  CLIENT_VERSION_HEADER.protocol,
  CLIENT_VERSION_HEADER.runtime,
  CONNECTION_TYPE_HEADER,
  CLOUD_REQUEST_HEADER.assetSha256,
  CLOUD_REQUEST_HEADER.expectedPrincipalId,
  CLOUD_REQUEST_HEADER.appVersion,
  ASSET_DELIVERY_HEADER,
  'traceparent',
  'tracestate',
  'baggage',
]);

export const FOLDER_FEED_HEADER = 'openknowledge-folder-feed';
export const FOLDER_FEED_JURISDICTION_HEADER = 'openknowledge-folder-feed-jurisdiction';
export const CLOUD_BRAIN_JURISDICTIONS = ['us', 'eu', 'fedramp'] as const;
export const FOLDER_FEED_REGIONS = ['global', ...CLOUD_BRAIN_JURISDICTIONS] as const;
export type FolderFeedRegion = (typeof FOLDER_FEED_REGIONS)[number];

export function folderFeedRegion(value: string | null): FolderFeedRegion | undefined {
  return FOLDER_FEED_REGIONS.find((region) => region === value);
}
