import type { BrainAudience, BrainSortField } from '@inkeep/openknowledge-core/public-api';
import type { QueryKey } from '@tanstack/react-query';
import { operationQueryKey } from '@/lib/data/operation-key';
import { accountQueryPrefix } from '@/lib/data/query-client';
import {
  FILE_INVITATIONS_FOR_YOU_LIMIT,
  INVITATIONS_FOR_YOU_LIMIT,
} from '@/lib/invitations-for-you';

export const OLDEST_WORKSPACES_FIRST = { sortOrder: 'asc' } as const;

export type BrainBytesSort = Extract<BrainSortField, 'size' | 'documentStorage' | 'assetStorage'>;

export type SettingsScope =
  | { readonly layer: 'account'; readonly accountId: string }
  | { readonly layer: 'workspace'; readonly accountId: string; readonly workspaceId: string }
  | {
      readonly layer: 'project';
      readonly accountId: string;
      readonly workspaceId: string;
      readonly brainId: string;
      readonly brainPath: string;
    };

export type SettingsLayerScope<TLayer extends SettingsScope['layer']> = Extract<
  SettingsScope,
  { readonly layer: TLayer }
>;

export function readKey(accountId: string, path: readonly string[], input?: unknown): QueryKey {
  return operationQueryKey(path, input, accountQueryPrefix(accountId));
}

export function signedInAccountKey(accountId: string): QueryKey {
  return readKey(accountId, ['me', 'get']);
}

export function settingsKeys(accountId: string) {
  return {
    sessions: () => readKey(accountId, ['me', 'sessions', 'list']),
    workspaces: () => readKey(accountId, ['workspaces', 'list'], {}),
    workspaceDetails: () => readKey(accountId, ['workspaces', 'get']),
    workspace: (workspaceId: string) => readKey(accountId, ['workspaces', 'get'], { workspaceId }),
    workspaceUsage: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'get'], { workspaceId, includeUsage: true }),
    discoveredBrains: () =>
      readKey(accountId, ['brains', 'list'], { sortBy: 'lastOpenedAt', sortOrder: 'desc' }),
    brains: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'brains', 'list'], { workspaceId }),
    workspaceBrainUsage: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'brains', 'list'], { workspaceId, includeUsage: true }),
    lastOpenedReadyBrain: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'brains', 'list'], {
        workspaceId,
        sortBy: 'lastOpenedAt',
        sortOrder: 'desc',
        limit: 1,
        until: 'ready-or-never-opened',
      }),
    largestBrains: (workspaceId: string, sortBy: BrainBytesSort = 'size') =>
      readKey(accountId, ['workspaces', 'brains', 'list'], {
        workspaceId,
        includeUsage: true,
        sortBy,
        sortOrder: 'desc',
      }),
    workspaceGuests: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'guests', 'list'], { workspaceId }),
    guestDetails: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'guests', 'get'], { workspaceId }),
    guest: (workspaceId: string, userId: string) =>
      readKey(accountId, ['workspaces', 'guests', 'get'], {
        workspaceId,
        userId,
        includeGrants: true,
      }),
    guestPage: (brainId: string, documentId: string) =>
      readKey(accountId, ['brains', 'documents', 'get'], { brainId, documentId }),
    guestInvitations: (workspaceId: string, brainId?: string) =>
      readKey(accountId, ['workspaces', 'invitations', 'list'], {
        workspaceId,
        kind: 'brain',
        brainId,
      }),
    workspaceMemberLists: () => readKey(accountId, ['workspaces', 'members', 'list']),
    brainMemberLists: () => readKey(accountId, ['members', 'list']),
    workspaceBrainUsageLists: () =>
      readKey(accountId, ['workspaces', 'brains', 'list'], { includeUsage: true }),
    workspaceActiveMembers: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'members', 'list'], { workspaceId, status: 'active' }),
    workspaceRoster: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'members', 'list'], { workspaceId, status: 'all' }),
    workspaceInvitations: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'invitations', 'list'], { workspaceId, kind: 'workspace' }),
    workspaceSentInvitations: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'invitations', 'list'], {
        workspaceId,
        sender: 'me',
        kind: 'workspace',
        status: 'pending',
      }),
    brainInvitationLists: () => readKey(accountId, ['brains', 'invitations', 'list']),
    brainInvitations: (brainId: string) =>
      readKey(accountId, ['brains', 'invitations', 'list'], { brainId }),
    workspaceCompanyDomains: (workspaceId: string) =>
      readKey(accountId, ['workspaces', 'companyDomains', 'list'], { workspaceId }),
    brainLists: () => readKey(accountId, ['workspaces', 'brains', 'list']),
    brainDetails: () => readKey(accountId, ['brains', 'get']),
    myBrainAccess: (brainId: string) =>
      readKey(accountId, ['brains', 'myAccess', 'get'], { brainId }),
    brainMembers: (brainId: string) => readKey(accountId, ['members', 'list'], { brainId }),
    brainSitePages: (brainId: string) =>
      readKey(accountId, ['brains', 'site', 'pages', 'list'], { brainId }),
    brainAudience: (brainId: string) =>
      readKey(accountId, ['brains', 'audience', 'get'], { brainId }),
    brain: (brainId: string) => readKey(accountId, ['brains', 'get'], { brainId }),
    brainTransferPreviews: () => readKey(accountId, ['brains', 'previewTransfer']),
    brainTransferPreview: (brainId: string, targetWorkspaceId: string, audience: BrainAudience) =>
      readKey(accountId, ['brains', 'previewTransfer'], {
        brainId,
        targetWorkspaceId,
        audience,
      }),
    documentAccess: (brainId: string) =>
      readKey(accountId, ['brains', 'documents', 'access', 'list'], { brainId }),
    brainUsage: (brainId: string) =>
      readKey(accountId, ['brains', 'get'], { brainId, includeUsage: true }),
    planOffers: () => readKey(accountId, ['plans', 'list'], {}),
    plan: (planId: string) => readKey(accountId, ['plans', 'get'], { planId }),
    invitationsForYou: () =>
      readKey(accountId, ['invitations', 'list'], {
        kind: 'workspace',
        limit: INVITATIONS_FOR_YOU_LIMIT,
        includeTotalCount: true,
      }),
    brainOffers: () => readKey(accountId, ['me', 'invitations', 'list'], { kind: 'brain' }),
    fileInvitationsForYou: () =>
      readKey(accountId, ['me', 'invitations', 'list'], {
        kind: 'document',
        limit: FILE_INVITATIONS_FOR_YOU_LIMIT,
      }),
    companyWorkspaces: () => readKey(accountId, ['me', 'joinableWorkspaces', 'list'], {}),
  };
}

export function workspaceReads(accountId: string): readonly QueryKey[] {
  const keys = settingsKeys(accountId);
  return [keys.workspaces(), keys.workspaceDetails()];
}

export function workspacePeopleReads(accountId: string, workspaceId: string): readonly QueryKey[] {
  const keys = settingsKeys(accountId);
  return [
    ...workspaceReads(accountId),
    keys.workspaceActiveMembers(workspaceId),
    keys.workspaceRoster(workspaceId),
    keys.workspaceInvitations(workspaceId),
    keys.brainMemberLists(),
    keys.brainInvitationLists(),
  ];
}

export function settingsKeyNamesDeletedResource(
  key: QueryKey,
  workspaceId: string,
  brainIds: ReadonlySet<string>,
): boolean {
  if (
    key.includes(workspaceId) ||
    key.some((part) => typeof part === 'string' && brainIds.has(part))
  )
    return true;
  const options = key[2];
  if (typeof options !== 'object' || options === null || !('input' in options)) return false;
  const input = options.input;
  if (typeof input !== 'object' || input === null) return false;
  return (
    ('workspaceId' in input && input.workspaceId === workspaceId) ||
    ('brainId' in input && typeof input.brainId === 'string' && brainIds.has(input.brainId))
  );
}

export function settingsScopeKey(scope: SettingsScope): QueryKey {
  switch (scope.layer) {
    case 'account':
      return [accountQueryPrefix(scope.accountId)];
    case 'workspace':
      return [accountQueryPrefix(scope.accountId), scope.workspaceId];
    case 'project':
      return [accountQueryPrefix(scope.accountId), scope.workspaceId, scope.brainId];
  }
}
