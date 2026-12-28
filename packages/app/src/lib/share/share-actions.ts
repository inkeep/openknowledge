import {
  classifyPublicApiError,
  DocumentAccessManagementRefusalSchema,
  decodeRefusal,
  isPrincipalMismatchRefusal,
  knownRows,
  type PublicApiClient,
  publicApiCallNotSent,
  publicApiChangeMayHaveApplied,
  REASON,
} from '@inkeep/openknowledge-core/public-api';
import {
  CancelledError,
  MutationObserver,
  type QueryKey,
  useMutationState,
} from '@tanstack/react-query';
import { connectBrainApi } from '@/lib/brain-api-support';
import { getBrainScopeGeneration } from '@/lib/brain-scope';
import {
  type BrainReadScope,
  brainReadKey,
  pageBrainReadScope,
  useBrainReadScope,
} from '@/lib/data/brain-read-scope';
import { patchCachedReads } from '@/lib/data/cached-reads';
import { queryClient, queryReadInFlight } from '@/lib/data/query-client';
import { classifyInvitationEmail, type InvitationEmail } from '@/lib/invitation-email-state';
import { clearInvitationLinkToast } from '@/lib/invitation-email-toast';
import { connectPublicApi } from '@/lib/public-api-client';
import {
  type DocumentAccess,
  type DocumentAccessPerson,
  documentAccessReadOptions,
  documentInvitationsKey,
  type GeneralAccess,
  knownGeneralAccess,
  type PendingFileInvitation,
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

type AccessChange = 'general-access' | 'viewer-access';

async function refreshSharing(
  documentId: string,
  confirmation?: { kind: AccessChange; generation: number },
): Promise<boolean> {
  const scope = pageBrainReadScope();
  const access =
    confirmation === undefined
      ? queryClient
          .invalidateQueries({ queryKey: documentAccessReadOptions(scope, documentId).queryKey })
          .then(() => false)
      : confirmAccessRead(documentId, confirmation.generation);
  const filters = { queryKey: documentInvitationsKey(scope, documentId) };
  const generalAccess = confirmation?.kind === 'general-access';
  const invitations = generalAccess
    ? queryClient.cancelQueries(filters).then(() => queryClient.invalidateQueries(filters))
    : queryClient.invalidateQueries(filters);
  const confirmed = await access;
  if (!generalAccess || !confirmed) await invitations;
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
  confirmation: AccessChange | 'write-response',
  send: (api: PublicApiClient) => Promise<T>,
  storeAnswer: (scope: BrainReadScope, answer: T) => Promise<void>,
): Promise<T> {
  const readScope = pageBrainReadScope();
  const accessChange =
    confirmation === 'write-response'
      ? undefined
      : { kind: confirmation, generation: getBrainScopeGeneration() };
  let result: T;
  try {
    result = await send(await client(scope));
  } catch (error) {
    const failure = shareFailureOf(error);
    if (!UNSETTLED.has(failure.kind)) await refreshSharing(documentId);
    throw error instanceof ShareActionError ? error : new ShareActionError(failure, error);
  }
  await storeAnswer(readScope, result);
  const confirmed = await refreshSharing(documentId, accessChange);
  if (
    accessChange !== undefined &&
    (!confirmed || getBrainScopeGeneration() !== accessChange.generation)
  )
    throw new ShareActionError({ kind: 'unanswered' }, null);
  return result;
}

async function runAccessChange<T>(
  documentId: string,
  kind: AccessChange,
  send: (api: PublicApiClient) => Promise<T>,
  applyAnswer: (access: DocumentAccess, answer: T) => DocumentAccess,
): Promise<void> {
  await runFor('project', documentId, kind, send, (scope, answer) =>
    patchCachedReads<DocumentAccess>(
      queryClient,
      documentAccessReadOptions(scope, documentId).queryKey,
      (access) => applyAnswer(access, answer),
    ),
  );
}

function patchInvitations(
  scope: BrainReadScope,
  documentId: string,
  patch: (pending: readonly PendingFileInvitation[]) => readonly PendingFileInvitation[],
): Promise<void> {
  return patchCachedReads(queryClient, documentInvitationsKey(scope, documentId), patch);
}

function withoutDirectShare(access: DocumentAccess, userId: string): DocumentAccess {
  return {
    ...access,
    people: access.people.flatMap((person) => {
      if (person.user.id !== userId) return [person];
      return person.accessFrom === 'document' ? [] : [{ ...person, direct: null }];
    }),
  };
}

function withPeople(
  access: DocumentAccess,
  added: readonly DocumentAccessPerson[],
): DocumentAccess {
  const addedIds = new Set(added.map(({ user }) => user.id));
  return {
    ...access,
    people: [...access.people.filter(({ user }) => !addedIds.has(user.id)), ...added],
  };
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
  return runAccessChange(
    target.documentId,
    'viewer-access',
    (api) =>
      api.brains.documents.access.add({
        brainId: target.brainId,
        documentId: target.documentId,
        grants: userIds.map((userId) => ({ userId, role: 'viewer' as const })),
      }),
    (access, { items }) => withPeople(access, knownRows(items)),
  );
}

export async function inviteByEmail(target: ShareTarget, email: string): Promise<InvitationEmail> {
  const { documentId } = target;
  const created = await runFor(
    'account',
    documentId,
    'write-response',
    async (api) => {
      const invitation = await api.workspaces.invitations.create({
        workspaceId: target.workspaceId,
        kind: 'document',
        brainId: target.brainId,
        documentId,
        email,
        role: 'viewer',
      });
      if (invitation.kind === 'workspace') throw new ShareActionError({ kind: 'unanswered' }, null);
      return invitation;
    },
    async (scope, answer) => {
      if (answer.kind !== 'document') return;
      const { invitationUrl: _url, emailDelivery: _delivery, ...invitation } = answer;
      await patchInvitations(scope, documentId, (pending) => [
        ...pending.filter(({ id }) => id !== invitation.id),
        invitation,
      ]);
    },
  );
  return classifyInvitationEmail(created);
}

function generalAccessChangeKey(scope: BrainReadScope, documentId: string | null): QueryKey {
  return brainReadKey(scope, ['brains', 'documents', 'access', 'update'], {
    brainId: scope.brainId,
    documentId,
  });
}

export async function setGeneralAccess(
  target: ShareTarget,
  generalAccess: GeneralAccess,
  generalAccessEtag: string,
): Promise<void> {
  const change = new MutationObserver(queryClient, {
    mutationKey: generalAccessChangeKey(pageBrainReadScope(), target.documentId),
    mutationFn: (next: GeneralAccess) =>
      runAccessChange(
        target.documentId,
        'general-access',
        (api) =>
          api.brains.documents.access.update({
            brainId: target.brainId,
            documentId: target.documentId,
            ifMatch: generalAccessEtag,
            generalAccess: next,
          }),
        (access, saved) => ({
          ...access,
          generalAccess: knownGeneralAccess(saved.generalAccess),
          generalAccessEtag: saved.etag,
        }),
      ),
  });
  await change.mutate(generalAccess).finally(() => change.reset());
  const { queryKey } = documentAccessReadOptions(pageBrainReadScope(), target.documentId);
  if (queryClient.getQueryData(queryKey)?.generalAccess !== generalAccess)
    throw new ShareActionError({ kind: 'changed' }, null);
}

export function usePendingGeneralAccess(documentId: string | null): GeneralAccess | null {
  const mutationKey = generalAccessChangeKey(useBrainReadScope(), documentId);
  const pending = useMutationState(
    {
      filters: { mutationKey, exact: true, status: 'pending' },
      select: ({ state }) => state.variables as GeneralAccess,
    },
    queryClient,
  );
  return pending.at(-1) ?? null;
}

export function removeViewer(
  target: ShareTarget,
  userId: string,
  grantEtag: string,
): Promise<void> {
  return runAccessChange(
    target.documentId,
    'viewer-access',
    (api) =>
      api.brains.documents.access.remove({
        params: { brainId: target.brainId, documentId: target.documentId, userId },
        query: { ifMatch: grantEtag },
      }),
    (access) => withoutDirectShare(access, userId),
  );
}

export async function revokeInvitation(target: ShareTarget, invitationId: string): Promise<void> {
  await runFor(
    'account',
    target.documentId,
    'write-response',
    (api) => api.workspaces.invitations.delete({ workspaceId: target.workspaceId, invitationId }),
    (scope) =>
      patchInvitations(scope, target.documentId, (pending) =>
        pending.filter(({ id }) => id !== invitationId),
      ),
  );
  clearInvitationLinkToast(invitationId);
}
