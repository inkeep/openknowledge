import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { CloudBrainId } from '@inkeep/openknowledge-core/names';
import {
  type CloudBrain,
  classifyPublicApiError,
  type PublicApiClient,
  publicApiRefusalRetryAfterMs,
  publicApiResponseIssueFields,
} from '@inkeep/openknowledge-core/public-api';
import type {
  DocumentItem,
  PrincipalSuccess as Principal,
} from '@inkeep/openknowledge-core/schemas/api';
import { principalCreatedAtOf } from '@inkeep/openknowledge-core/schemas/api';
import {
  type AccessRetry,
  NO_AUTOMATIC_RETRY,
  RETRY_WITH_BACKOFF,
} from '@/lib/brain-admission-state';
import {
  accessFromCapabilities,
  type BrainAccess,
  fileViewAccess,
  isDesktopPage,
  VIEW_ONLY_ACCESS,
} from '@/lib/brain-capabilities';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { documentNameParts, isPagePath } from '@/lib/listed-entry';
import type { PendingBrainRecord } from '@/lib/pending-brain-record';
import type { PrincipalIdentity } from '@/lib/principal-identity';
import { warnPublicApiFailure, warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { recheckReleaseFloorAfterUnreadableAnswer } from '@/lib/release-floor-recheck';
import { toIsoString } from '@/lib/time';
import type { FileAccess } from './file-access';
import { AccountSessionSignedOut, type SignedInAccount } from './shell-data';
import { signedInPrincipal } from './signed-in-principal';

export type BrainAccessClassification =
  | {
      readonly kind: 'member';
      readonly brain: CloudBrain;
      readonly principalId: string;
      readonly linkedPage?: Promise<{ path: DocumentPath; size: number } | null>;
    }
  | {
      readonly kind: 'setting-up';
      readonly brain: CloudBrain;
      readonly principalId: string;
    }
  | {
      readonly kind: 'pending';
      readonly record: SettingUpPendingBrain;
      readonly principal: PrincipalIdentity;
      readonly principalId: string;
      readonly serverRead: PendingBrainServerRead;
    }
  | SavedBrainAccess
  | FileAccess
  | NoAccess
  | CannotSayAccess;

type CannotSayAccess = {
  readonly kind: 'signed-out' | 'unavailable' | 'offline';
} & Partial<AccessUnread>;

export interface NoAccess extends Partial<AccessUnread> {
  readonly kind: 'none';
  readonly refusedByCloud?: true;
  readonly reopening?: true;
  readonly askedById?: CloudBrainId;
}

export interface AccessUnread {
  readonly retry: AccessRetry;
  readonly beingApplied?: true;
}

export interface SavedBrainAccess {
  readonly kind: 'saved';
  readonly openedById: boolean;
  readonly brain: CloudBrainRef;
  readonly name: string;
  readonly config: Record<string, unknown>;
  readonly principal: Principal;
}

export type SettingUpPendingBrain = Extract<PendingBrainRecord, { phase: 'accepted' | 'ready' }>;
export type PendingBrainServerRead = 'skipped' | 'answered' | 'failed';
export type SettingUpAccess = Extract<BrainAccessClassification, { kind: 'setting-up' }>;
export type PendingBrainAccess = Extract<BrainAccessClassification, { kind: 'pending' }>;

const PENDING_BRAIN_ACCESS: BrainAccess = Object.freeze({ canEdit: true, canComment: true });

export function pendingBrainAccess(
  record: SettingUpPendingBrain,
  account: Pick<SignedInAccount, 'id' | 'name' | 'email' | 'image'>,
  serverRead: PendingBrainServerRead,
): PendingBrainAccess {
  return {
    kind: 'pending',
    record,
    principalId: account.id,
    principal: signedInPrincipal(
      account,
      principalCreatedAtOf(toIsoString(record.createdAt) ?? ''),
    ),
    serverRead,
  };
}

export interface BrainAccessInput {
  readonly workspaceId: string;
  readonly brainId: string;
  readonly principalId: string;
  readonly path: DocumentPath | null;
}

export type AccessRead = 'account' | 'project' | 'file';

export function describeAccessFailure(error: unknown, read: AccessRead) {
  return {
    read,
    status: classifyPublicApiError(error).status ?? null,
    errorName: error instanceof Error ? error.name : typeof error,
  };
}

function accessRetryOf(error: unknown): AccessRetry {
  const after = publicApiRefusalRetryAfterMs(error, Date.now());
  if (after !== undefined) return { kind: 'after', ms: after };
  const { kind, status } = classifyPublicApiError(error);
  return status === undefined && (kind === 'network' || kind === 'timeout')
    ? RETRY_WITH_BACKOFF
    : NO_AUTOMATIC_RETRY;
}

export function accessUnread(error: unknown): AccessUnread {
  return {
    retry: accessRetryOf(error),
    ...(classifyPublicApiError(error).cause === 'MEMBERSHIP_PENDING' && { beingApplied: true }),
  };
}

export function accessFailure(error: unknown, read: AccessRead): NoAccess | CannotSayAccess {
  const kind = brainAccessFailure(error, read);
  if (kind === 'unavailable') return { kind, ...accessUnread(error) };
  return kind === 'none' && classifyPublicApiError(error).source === 'api'
    ? { kind, refusedByCloud: true }
    : { kind };
}

const ACCESS_READ_PROCEDURE: Readonly<Record<AccessRead, string>> = {
  account: 'me.get',
  project: 'workspaces.brains.get',
  file: 'brains.documents.lookup',
};

export function brainAccessFailure(
  error: unknown,
  read: AccessRead,
): 'none' | 'signed-out' | 'unavailable' | 'offline' {
  if (error instanceof AccountSessionSignedOut) return 'signed-out';
  const { source, code, status, kind } = classifyPublicApiError(error);
  if (source === 'api' && code === 'UNAUTHORIZED') return 'signed-out';
  if (status === 403 || status === 404) return 'none';
  if (status === undefined && navigator.onLine === false && !isDesktopPage()) return 'offline';
  warnPublicApiFailure('project-access-unavailable', error, { read });
  if (kind === 'malformed-response') {
    warnUnreadablePublicApiResponse(
      'brain-access',
      ACCESS_READ_PROCEDURE[read],
      status ?? null,
      publicApiResponseIssueFields(error),
    );
    void recheckReleaseFloorAfterUnreadableAnswer();
  }
  return 'unavailable';
}

export type BrainMembership = Exclude<
  BrainAccessClassification,
  FileAccess | PendingBrainAccess | SavedBrainAccess
>;

export async function readBrainMembership(
  api: PublicApiClient,
  { workspaceId, brainId, principalId }: Omit<BrainAccessInput, 'path'>,
  signal: AbortSignal,
  read: () => Promise<CloudBrain> = () =>
    api.workspaces.brains.get({ workspaceId, brainId }, { signal }),
): Promise<BrainMembership> {
  try {
    const brain = await read();
    signal.throwIfAborted();
    switch (brain.status) {
      case 'ready':
      case 'suspended':
        return { kind: 'member', brain, principalId };
      case 'pending':
        return { kind: 'setting-up', brain, principalId };
      case 'reopening':
        return { kind: 'none', reopening: true };
      default:
        return { kind: 'unavailable' };
    }
  } catch (error) {
    signal.throwIfAborted();
    return accessFailure(error, 'project');
  }
}

export async function readBrainAccess(
  api: PublicApiClient,
  input: BrainAccessInput,
  signal: AbortSignal,
  readMembership: () => Promise<BrainMembership> = () => readBrainMembership(api, input, signal),
): Promise<BrainAccessClassification> {
  const { brainId, path, principalId, workspaceId } = input;
  if (path === null) return readMembership();
  const fileLookup = new AbortController();
  const file = api.brains.documents.lookup(
    { brainId, path },
    { signal: AbortSignal.any([signal, fileLookup.signal]) },
  );
  file.catch(() => undefined);
  let membership: BrainMembership;
  try {
    membership = await readMembership();
    signal.throwIfAborted();
  } catch (error) {
    fileLookup.abort();
    throw error;
  }
  if (membership.kind === 'member' && membership.brain.status === 'ready' && isPagePath(path)) {
    return {
      ...membership,
      linkedPage: file.then(
        (document) =>
          !signal.aborted &&
          document.brainId === membership.brain.id &&
          document.path === path &&
          document.documentType === 'markdown'
            ? { path, size: document.size }
            : null,
        () => null,
      ),
    };
  }
  if (membership.kind !== 'none' || membership.reopening) {
    fileLookup.abort();
    return membership;
  }
  try {
    return { ...fileLocatorOf(await file), kind: 'file', workspaceId, principalId };
  } catch (error) {
    signal.throwIfAborted();
    return accessFailure(error, 'file');
  }
}

export type FileLocator = Pick<
  FileAccess,
  'brainId' | 'documentId' | 'documentPath' | 'docExt' | 'path' | 'capabilities'
>;

export function fileLocatorOf(document: DocumentItem): FileLocator {
  if (document.capabilities === undefined)
    throw new Error('A Cloud document read answered without capabilities.');
  return {
    brainId: document.brainId,
    documentId: document.id,
    path: storedDocumentPath(document.path),
    ...documentNameParts(document),
    capabilities: document.capabilities,
  };
}

export function brainAccessPermissions(access: BrainAccessClassification): BrainAccess | null {
  switch (access.kind) {
    case 'member':
      return accessFromCapabilities(access.brain.capabilities);
    case 'pending':
      return PENDING_BRAIN_ACCESS;
    case 'file':
      return fileViewAccess(access.capabilities);
    case 'setting-up':
    case 'none':
    case 'signed-out':
      return VIEW_ONLY_ACCESS;
    case 'saved':
    case 'unavailable':
    case 'offline':
      return null;
  }
}
