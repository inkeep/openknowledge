import {
  classifyPublicApiError,
  DocumentAccessManagementRefusalSchema,
  decodeRefusal,
  isPrincipalMismatchRefusal,
  type PublicApiClient,
  publicApiCallNotSent,
  publicApiChangeMayHaveApplied,
  REASON,
} from '@inkeep/openknowledge-core/public-api';
import { CancelledError } from '@tanstack/react-query';
import { connectBrainApi } from '@/lib/brain-api-support';
import { getBrainScopeGeneration } from '@/lib/brain-scope';
import { pageBrainReadScope } from '@/lib/data/brain-read-scope';
import { queryClient, queryReadInFlight } from '@/lib/data/query-client';
import { classifyInvitationEmail, type InvitationEmail } from '@/lib/invitation-email-state';
import { clearInvitationLinkToast } from '@/lib/invitation-email-toast';
import { connectPublicApi } from '@/lib/public-api-client';
import {
  documentAccessReadOptions,
  documentInvitationsKey,
  type GeneralAccess,
} from './share-reads';

export type ShareActionFailure =
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'read-only' }
  | { readonly kind: 'changed' }
  | { readonly kind: 'conflict' }
  | { readonly kind: 'sharing-conflict' }
  | { readonly kind: 'brain-access-blocked' }
  | { readonly kind: 'already-member' }
  | { readonly kind: 'already-invited' }
  | { readonly kind: 'known-guest'; readonly userId: string }
  | { readonly kind: 'client-outdated' }
  | { readonly kind: 'limit'; readonly retryAt: string }
  | { readonly kind: 'unanswered' }
  | { readonly kind: 'failed' };

class ShareActionError extends Error {
  override name = 'ShareActionError';
  readonly failure: ShareActionFailure;

  constructor(failure: ShareActionFailure, cause: unknown) {
    super(`The share action ended ${failure.kind}.`, { cause });
    this.failure = failure;
  }
}

export function shareFailureOf(error: unknown): ShareActionFailure {
  if (error instanceof ShareActionError) return error.failure;
  if (isPrincipalMismatchRefusal(error)) return { kind: 'signed-out' };
  const classified = classifyPublicApiError(error);
  if (publicApiChangeMayHaveApplied(classified)) return { kind: 'unanswered' };
  if (classified.source !== 'api') return { kind: 'failed' };
  if (classified.cause === 'WORKSPACE_READ_ONLY') return { kind: 'read-only' };
  if (classified.cause === 'MEMBER_LIMIT' || classified.cause === 'GUEST_WORKSPACE_LIMIT')
    return { kind: 'sharing-conflict' };
  switch (classified.kind) {
    case 'unauthorized':
      return { kind: 'signed-out' };
    case 'forbidden':
    case 'not-found':
      return { kind: 'refused' };
    case 'precondition-failed':
      return { kind: 'changed' };
    case 'client-outdated':
      return { kind: 'client-outdated' };
    case 'conflict': {
      if (!classified.defined) return { kind: 'conflict' };
      const known = decodeRefusal(classified.data);
      if (known.reason === 'invitation_limit') return { kind: 'limit', retryAt: known.retryAt };
      if (known.reason === 'recipient_is_member') return { kind: 'already-member' };
      if (known.reason === 'already_invited') return { kind: 'already-invited' };
      if (known.reason === 'recipient_is_guest')
        return { kind: 'known-guest', userId: known.userId };
      if (known.reason === REASON.brain_access_blocked) return { kind: 'brain-access-blocked' };
      const refusal = DocumentAccessManagementRefusalSchema.safeParse(classified.data).data;
      return refusal?.reason === 'sharing_conflict'
        ? { kind: 'sharing-conflict' }
        : { kind: 'conflict' };
    }
    default:
      return { kind: 'failed' };
  }
}

type ShareApi = 'account' | 'project';

async function client(scope: ShareApi): Promise<PublicApiClient> {
  if (scope === 'project') {
    const { api } = await connectBrainApi('except-outputs').catch((error: unknown) => {
      throw publicApiCallNotSent(error);
    });
    return api;
  }
  const api = await connectPublicApi({ validation: 'except-outputs' }).catch((error: unknown) => {
    throw publicApiCallNotSent(error);
  });
  if (api === undefined) throw new ShareActionError({ kind: 'failed' }, null);
  return api;
}

const UNSETTLED: ReadonlySet<ShareActionFailure['kind']> = new Set([
  'failed',
  'signed-out',
  'client-outdated',
]);

async function refreshSharing(documentId: string, confirmationScope?: number): Promise<boolean> {
  const scope = pageBrainReadScope();
  const [confirmed] = await Promise.all([
    confirmationScope === undefined
      ? queryClient
          .invalidateQueries({ queryKey: documentAccessReadOptions(scope, documentId).queryKey })
          .then(() => false)
      : confirmAccessRead(documentId, confirmationScope),
    queryClient.invalidateQueries({ queryKey: documentInvitationsKey(scope, documentId) }),
  ]);
  return confirmed;
}

async function confirmAccessRead(documentId: string, brainScope: number): Promise<boolean> {
  const sameBrain = () => getBrainScopeGeneration() === brainScope;
  if (!sameBrain()) return false;
  const access = documentAccessReadOptions(pageBrainReadScope(), documentId);
  const { queryKey } = access;
  const filters = { queryKey, exact: true };
  await queryClient.cancelQueries(filters);
  if (!sameBrain()) return false;
  void queryClient.invalidateQueries({ ...filters, refetchType: 'none' });
  while (sameBrain()) {
    try {
      const load = queryClient.query({ ...access, staleTime: 0 });
      const read = queryReadInFlight(queryKey);
      await Promise.all([load, read]);
      return read !== undefined && sameBrain();
    } catch (error) {
      if (!(error instanceof CancelledError)) return false;
    }
  }
  return false;
}

async function runFor<T>(
  scope: ShareApi,
  documentId: string,
  confirmation: 'access-read' | 'write-response',
  send: (api: PublicApiClient) => Promise<T>,
): Promise<T> {
  const confirmationScope = confirmation === 'access-read' ? getBrainScopeGeneration() : undefined;
  let result: T;
  try {
    result = await send(await client(scope));
  } catch (error) {
    const failure = shareFailureOf(error);
    if (!UNSETTLED.has(failure.kind)) await refreshSharing(documentId);
    throw error instanceof ShareActionError ? error : new ShareActionError(failure, error);
  }
  const confirmed = await refreshSharing(documentId, confirmationScope);
  if (
    confirmationScope !== undefined &&
    (!confirmed || getBrainScopeGeneration() !== confirmationScope)
  )
    throw new ShareActionError({ kind: 'unanswered' }, null);
  return result;
}

async function runAccessChange(
  documentId: string,
  send: (api: PublicApiClient) => Promise<unknown>,
): Promise<void> {
  await runFor('project', documentId, 'access-read', send);
}

export interface ShareTarget {
  readonly brainId: string;
  readonly workspaceId: string;
  readonly documentId: string;
}

export function isBlockedAccessRead(error: unknown): boolean {
  return readFailureOf(error).kind === 'brain-access-blocked';
}

function readFailureOf(error: unknown): ShareActionFailure {
  const failure = shareFailureOf(error);
  return failure.kind === 'unanswered' ? { kind: 'failed' } : failure;
}

export function addViewers(target: ShareTarget, userIds: readonly string[]): Promise<void> {
  return runAccessChange(target.documentId, (api) =>
    api.brains.documents.access.add({
      brainId: target.brainId,
      documentId: target.documentId,
      grants: userIds.map((userId) => ({ userId, role: 'viewer' as const })),
    }),
  );
}

export function inviteByEmail(target: ShareTarget, email: string): Promise<InvitationEmail> {
  return runFor('account', target.documentId, 'write-response', async (api) => {
    const invitation = await api.workspaces.invitations.create({
      workspaceId: target.workspaceId,
      kind: 'document',
      brainId: target.brainId,
      documentId: target.documentId,
      email,
      role: 'viewer',
    });
    if (invitation.kind === 'workspace') throw new ShareActionError({ kind: 'unanswered' }, null);
    return classifyInvitationEmail(invitation);
  });
}

export async function setGeneralAccess(
  target: ShareTarget,
  generalAccess: GeneralAccess,
  generalAccessEtag: string,
): Promise<void> {
  await runAccessChange(target.documentId, (api) =>
    api.brains.documents.access.update({
      brainId: target.brainId,
      documentId: target.documentId,
      ifMatch: generalAccessEtag,
      generalAccess,
    }),
  );
  const { queryKey } = documentAccessReadOptions(pageBrainReadScope(), target.documentId);
  if (queryClient.getQueryData(queryKey)?.generalAccess !== generalAccess)
    throw new ShareActionError({ kind: 'changed' }, null);
}

export function removeViewer(
  target: ShareTarget,
  userId: string,
  grantEtag: string,
): Promise<void> {
  return runAccessChange(target.documentId, (api) =>
    api.brains.documents.access.remove({
      params: { brainId: target.brainId, documentId: target.documentId, userId },
      query: { ifMatch: grantEtag },
    }),
  );
}

export async function revokeInvitation(target: ShareTarget, invitationId: string): Promise<void> {
  await runFor('account', target.documentId, 'write-response', (api) =>
    api.workspaces.invitations.delete({ workspaceId: target.workspaceId, invitationId }),
  );
  clearInvitationLinkToast(invitationId);
}
