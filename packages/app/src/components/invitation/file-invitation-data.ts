import type { PublicApiClient, PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { siteAddress } from '@/lib/app-route';
import { endAccountSession } from '@/lib/data/end-account-session';
import {
  type GuestLimit,
  guestLimitOf,
  type InvitationHoldUp,
  invitationHoldUp,
} from '@/lib/invitation-hold-up';
import type { PublicApiFailure } from '@/lib/public-api-failure-data';

export type FileInvitationPreview = Extract<
  PublicApiOutputs['invitations']['get'],
  { kind: 'document' }
>;

export interface FileInvitationLink {
  readonly invitationId: string;
  readonly token: string;
}

type SignedInAccount = PublicApiOutputs['me']['get'];

type PendingReason = InvitationHoldUp['reason'] | GuestLimit;

export type FileInvitationView =
  | { readonly kind: 'deactivated'; readonly account: SignedInAccount }
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: PendingReason }
  | { readonly kind: 'ended'; readonly preview: FileInvitationPreview }
  | { readonly kind: 'signed-out'; readonly preview: FileInvitationPreview }
  | {
      readonly kind: 'wrong-account';
      readonly preview: FileInvitationPreview;
      readonly account: Pick<SignedInAccount, 'id' | 'email'>;
    }
  | { readonly kind: 'open'; readonly href: string };

const FILE_INVITATION_PATH = /^\/file-invitations\/([^/]+)\/?$/;

const TOKEN_LENGTH = { min: 32, max: 200 } as const;

export function fileInvitationLinkOf(pathname: string, search: string): FileInvitationLink | null {
  const match = FILE_INVITATION_PATH.exec(pathname);
  if (!match?.[1]) return null;
  const token = new URLSearchParams(search).get('token') ?? '';
  try {
    return { invitationId: decodeURIComponent(match[1]), token };
  } catch {
    return { invitationId: match[1], token: '' };
  }
}

function isWholeLink(link: FileInvitationLink): boolean {
  return link.token.length >= TOKEN_LENGTH.min && link.token.length <= TOKEN_LENGTH.max;
}

export function fileInvitationHref(link: FileInvitationLink): string {
  return `/file-invitations/${encodeURIComponent(link.invitationId)}?${new URLSearchParams({ token: link.token })}`;
}

type Failure =
  | { readonly kind: PublicApiFailure['kind'] | 'account-deactivated' }
  | { readonly kind: 'pending'; readonly reason: PendingReason };

async function failureOf(error: unknown): Promise<Failure> {
  const publicApi = await import('@inkeep/openknowledge-core/public-api');
  if (publicApi.isAccountDeactivatedRefusal(error)) return { kind: 'account-deactivated' };
  const failure = publicApi.classifyPublicApiError(error);
  const reason = guestLimitOf(failure) ?? invitationHoldUp(publicApi, failure)?.reason;
  if (reason !== undefined) return { kind: 'pending', reason };
  if (failure.kind === 'unauthorized') endAccountSession();
  return { kind: failure.kind };
}

function unavailable(stage: string, error: unknown): FileInvitationView {
  console.warn(`[file-invitation] ${stage} failed`, error);
  return { kind: 'unavailable' };
}

async function deactivatedAccount(
  api: PublicApiClient,
  signal: AbortSignal,
  stage: string,
  refusal: unknown,
): Promise<FileInvitationView> {
  try {
    const account = await api.me.get(undefined, { signal });
    return account.deactivatedAt === null
      ? unavailable(stage, refusal)
      : { kind: 'deactivated', account };
  } catch (error) {
    signal.throwIfAborted();
    return unavailable('account', error);
  }
}

async function otherAccountView(
  api: PublicApiClient,
  preview: FileInvitationPreview,
  signal: AbortSignal,
): Promise<FileInvitationView> {
  try {
    const account = await api.me.get(undefined, { signal });
    if (account.deactivatedAt !== null) return { kind: 'deactivated', account };
    return { kind: 'wrong-account', preview, account };
  } catch (error) {
    signal.throwIfAborted();
    if ((await failureOf(error)).kind === 'unauthorized') return { kind: 'signed-out', preview };
    return unavailable('account', error);
  }
}

async function acceptedView(
  api: PublicApiClient,
  link: FileInvitationLink,
  preview: FileInvitationPreview,
  signal: AbortSignal,
): Promise<FileInvitationView> {
  try {
    const accepted = await api.me.invitations.accept(
      { invitationId: link.invitationId },
      { signal },
    );
    if (accepted.kind !== 'document') return { kind: 'not-found' };
    return { kind: 'open', href: siteAddress(accepted.url) };
  } catch (error) {
    signal.throwIfAborted();
    const failure = await failureOf(error);
    if (failure.kind === 'pending') return { kind: failure.reason };
    const { kind } = failure;
    if (kind === 'account-deactivated') return deactivatedAccount(api, signal, 'accept', error);
    if (kind === 'conflict' || kind === 'not-found' || kind === 'forbidden')
      return { kind: 'ended', preview };
    if (kind === 'unauthorized') return { kind: 'signed-out', preview };
    return unavailable('accept', error);
  }
}

export async function loadFileInvitation(
  api: PublicApiClient,
  link: FileInvitationLink,
  options: { signal: AbortSignal },
): Promise<FileInvitationView> {
  const { signal } = options;
  if (!isWholeLink(link)) return { kind: 'not-found' };
  let preview: FileInvitationPreview;
  try {
    const read = await api.invitations.get(link, { signal });
    if (read.kind === 'unknown') return { kind: 'unsupported' };
    if (read.kind !== 'document') return { kind: 'not-found' };
    preview = read;
  } catch (error) {
    signal.throwIfAborted();
    const { kind } = await failureOf(error);
    return kind === 'not-found' || kind === 'invalid-request'
      ? { kind: 'not-found' }
      : unavailable('preview', error);
  }
  if (preview.status !== 'pending' && preview.status !== 'accepted')
    return { kind: 'ended', preview };
  try {
    const invitation = await api.me.invitations.get(
      { invitationId: link.invitationId },
      { signal },
    );
    if (invitation.kind === 'unknown') return { kind: 'unsupported' };
    if (invitation.kind !== 'document') return { kind: 'not-found' };
  } catch (error) {
    signal.throwIfAborted();
    const { kind } = await failureOf(error);
    if (kind === 'unauthorized') return { kind: 'signed-out', preview };
    if (kind === 'not-found') return otherAccountView(api, preview, signal);
    if (kind === 'account-deactivated') return deactivatedAccount(api, signal, 'invitation', error);
    return unavailable('invitation', error);
  }
  return acceptedView(api, link, preview, signal);
}
